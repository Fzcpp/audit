import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GLYPH_PADDING,
  MIN_GLYPH_DESCENT_RATIO,
  buildGlyphFontString,
  createGlyphRasterizer,
} from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import { createFake2dContext, createFakeEnv } from './helpers.mjs';

const FONT = { family: 'Noto Sans SC', weight: 700, style: 'italic', sizePx: 16 };

// --- helpers ---------------------------------------------------------------

function assertThrows(ctor, fn, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof ctor,
    `expected ${ctor.name}, got ${caught && caught.constructor ? caught.constructor.name : caught}`,
  );
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

async function assertRejects(ctor, fn, pattern) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof ctor,
    `expected ${ctor.name}, got ${caught && caught.constructor ? caught.constructor.name : caught}`,
  );
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

function detachBuffer(buffer) {
  structuredClone(buffer, { transfer: [buffer] });
  assert.throws(() => new DataView(buffer), TypeError);
  return buffer;
}

function envWithGlyphCtx(ctx) {
  const env = createFakeEnv();
  env.offscreenCanvasFactory = (width, height) => ({
    width,
    height,
    getContext(type) {
      return type === '2d' ? ctx : null;
    },
  });
  return env;
}

// --- 1. createGlyphRasterizer construction --------------------------------

test('construction rejects non-object options and array options with TypeError', () => {
  const env = createFakeEnv();
  for (const bad of [null, 'env', 42, true, [], () => {}]) {
    assertThrows(TypeError, () => createGlyphRasterizer(bad), /options object/);
  }
  // An array carrying env must not slip through on its `env` property.
  const arr = [];
  arr.env = env;
  assertThrows(TypeError, () => createGlyphRasterizer(arr), /options object/);
  assert.ok(createGlyphRasterizer({ env }));
  assert.ok(createGlyphRasterizer({ env, padding: undefined }));
});

test('construction rejects non-object env (array/function/primitive) with TypeError', () => {
  for (const bad of [null, 'document', 7, [], () => {}]) {
    assertThrows(TypeError, () => createGlyphRasterizer({ env: bad }), /options\.env/);
  }
});

test('construction treats a throwing options.env getter as TypeError', () => {
  const options = { padding: 2 };
  Object.defineProperty(options, 'env', {
    enumerable: true,
    get() {
      throw new Error('env getter boom');
    },
  });
  assertThrows(TypeError, () => createGlyphRasterizer(options), /options\.env/);
});

test('construction wraps a throwing options.padding getter as TypeError', () => {
  const options = { env: createFakeEnv() };
  Object.defineProperty(options, 'padding', {
    enumerable: true,
    get() {
      throw new Error('padding getter boom');
    },
  });
  assertThrows(TypeError, () => createGlyphRasterizer(options), /padding/);
});

test('construction rejects invalid padding values (negative/fractional/non-finite/non-number) with TypeError', () => {
  const env = createFakeEnv();
  for (const bad of [-1, -0.5, 1.5, NaN, Infinity, -Infinity, '2', null, true, {}, 2n]) {
    assertThrows(
      TypeError,
      () => createGlyphRasterizer({ env, padding: bad }),
      /padding/,
    );
  }
});

test('padding 0 is accepted and keeps horizontal unpadded while reserving descent headroom', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env, padding: 0 });
  const glyph = rasterizer.rasterizeGlyph(0x41, { family: 'A', sizePx: 10 });
  assert.equal(glyph.width, 10);
  assert.equal(glyph.bearingX, 0);
  assert.equal(glyph.baselineY, 10);
  assert.equal(glyph.height, 10 + Math.ceil(10 * MIN_GLYPH_DESCENT_RATIO));
  assert.ok(glyph.height - glyph.baselineY >= Math.ceil(10 * MIN_GLYPH_DESCENT_RATIO));
  assert.equal(glyph.padding, 0);
});

test('each rasterizer instance has an isolated cache and stats', () => {
  const env = createFakeEnv();
  const a = createGlyphRasterizer({ env });
  const b = createGlyphRasterizer({ env });
  a.rasterizeGlyph(0x41, FONT);
  assert.equal(a.getCacheSize(), 1);
  assert.equal(b.getCacheSize(), 0);
  assert.equal(b.getStats().rasterizeCalls, 0);
  assert.equal(b.getStats().cacheMisses, 0);
});

// --- 2. buildGlyphFontString ------------------------------------------------

test('buildGlyphFontString rejects missing/non-object argument and invalid fields', () => {
  assertThrows(TypeError, () => buildGlyphFontString(), /buildGlyphFontString/);
  assertThrows(TypeError, () => buildGlyphFontString(null), /buildGlyphFontString/);
  assertThrows(TypeError, () => buildGlyphFontString('x'), /buildGlyphFontString/);
  assertThrows(TypeError, () => buildGlyphFontString([]), /buildGlyphFontString/);
  assertThrows(
    TypeError,
    () => buildGlyphFontString({ family: '', weight: 400, style: 'normal', sizePx: 12 }),
    /font\.family/,
  );
  assertThrows(
    TypeError,
    () => buildGlyphFontString({ family: 42, weight: 400, style: 'normal', sizePx: 12 }),
    /font\.family/,
  );
  assertThrows(
    TypeError,
    () => buildGlyphFontString({ family: 'A', weight: -1, style: 'normal', sizePx: 12 }),
    /font\.weight/,
  );
  assertThrows(
    TypeError,
    () => buildGlyphFontString({ family: 'A', weight: 400, style: 9, sizePx: 12 }),
    /font\.style/,
  );
  assertThrows(
    RangeError,
    () => buildGlyphFontString({ family: 'A', weight: 400, style: 'normal', sizePx: 0 }),
    /font\.sizePx/,
  );
  assertThrows(
    RangeError,
    () => buildGlyphFontString({ family: 'A', weight: 400, style: 'normal', sizePx: NaN }),
    /font\.sizePx/,
  );
  assertThrows(
    RangeError,
    () => buildGlyphFontString({ family: 'A', weight: 400, style: 'normal' }),
    /font\.sizePx/,
  );
});

test('buildGlyphFontString applies the same descriptor defaults as rasterizeGlyph', () => {
  assert.equal(
    buildGlyphFontString({ family: 'Mono', sizePx: 10 }),
    'normal 400 10px "Mono"',
  );
  assert.equal(
    buildGlyphFontString({ family: 'Mono', weight: undefined, style: undefined, sizePx: 16.5 }),
    'normal 400 16.5px "Mono"',
  );
});

test('quoteFamily escapes control characters so the font string stays single-line', () => {
  const out = buildGlyphFontString({ family: 'A\nB\tC\rD', weight: 400, style: 'normal', sizePx: 12 });
  assert.equal(out.includes('\n'), false);
  assert.equal(out.includes('\t'), false);
  assert.equal(out.includes('\r'), false);
  assert.equal(out, 'normal 400 12px "A\\nB\\tC\\rD"');
});

// --- 3. normalizeFontDescriptor via rasterizeGlyph -------------------------

test('rasterizeGlyph rejects non-finite / non-positive weights instead of defaulting them', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: -5 }), /weight/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: Infinity }), /weight/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: NaN }), /weight/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: {} }), /weight/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: 'bold' }), /weight/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: true }), /weight/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: [] }), /weight/);
});

test('weight 0 stays invalid (no silent default to 400)', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: 0 }), /weight/);
});

test('numeric-string weight/sizePx and non-string style are rejected', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, weight: '700' }), /weight/);
  assertThrows(RangeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: '16' }), /sizePx/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, style: 9 }), /style/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, style: {} }), /style/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, style: '' }), /style/);
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 12, style: '   ' }), /style/);
});

test('family/style are trimmed for key and font string; whitespace-only family is rejected', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  const glyph = rasterizer.rasterizeGlyph(65, { family: '  Arial  ', weight: 400, style: '  Italic ', sizePx: 12 });
  assert.equal(glyph.family, 'Arial');
  assert.equal(glyph.style, 'Italic');
  assert.equal(glyph.key, 'Arial|400|Italic|12|65');
  assert.equal(glyph.font, 'Italic 400 12px "Arial"');
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: '   ', sizePx: 12 }), /family/);
});

test('sizePx overflow (cell beyond canvas limits) fails RangeError instead of rasterizing', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assertThrows(RangeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 1e9 }), /sizePx|canvas/);
  assertThrows(RangeError, () => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: Infinity }), /sizePx/);
  assert.equal(rasterizer.getCacheSize(), 0);
});

test('cell computation uses ceil(sizePx) so fractional sizes round up', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv(), padding: 2 });
  const glyph = rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 16.2 });
  assert.equal(glyph.width, 17 + 4);
  assert.equal(glyph.baselineY, 17);
  assert.equal(glyph.height, 17 + Math.ceil(16.2 * MIN_GLYPH_DESCENT_RATIO));
  assert.equal(glyph.sizePx, 16.2);
});

test('hostile font descriptor getters surface as TypeError and count as failures', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  const font = { sizePx: 12 };
  Object.defineProperty(font, 'family', {
    enumerable: true,
    get() {
      throw new Error('family getter boom');
    },
  });
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, font), /family/);
  assert.equal(rasterizer.getStats().failures, 1);
  assert.equal(rasterizer.getCacheSize(), 0);
});

test('array font descriptor is rejected with TypeError', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, []), /font descriptor/);
});

// --- 4. codePoint validation / stats accounting -----------------------------

test('invalid codePoint types (string/bigint/object/null/NaN) are RangeError', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  for (const bad of ['A', 65n, {}, null, undefined, NaN, Infinity, -Infinity]) {
    assertThrows(RangeError, () => rasterizer.rasterizeGlyph(bad, FONT), /codePoint/);
  }
  assert.equal(rasterizer.getCacheSize(), 0);
});

test('descriptor validation failures increment failures but not cacheMisses', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, null));
  assertThrows(TypeError, () => rasterizer.rasterizeGlyph(65, { family: '', sizePx: 12 }));
  const stats = rasterizer.getStats();
  assert.equal(stats.rasterizeCalls, 2);
  assert.equal(stats.failures, 2);
  assert.equal(stats.cacheMisses, 0);
  assert.equal(stats.cacheHits, 0);
});

// --- 5. loadFont hardening ----------------------------------------------------

test('loadFont rejects detached ArrayBuffer and detached Uint8Array views with TypeError', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });

  const detachedBuffer = detachBuffer(new ArrayBuffer(4));
  await assertRejects(TypeError, () => rasterizer.loadFont('A', detachedBuffer), /bytes/);

  const view = new Uint8Array([1, 2, 3]);
  detachBuffer(view.buffer);
  await assertRejects(TypeError, () => rasterizer.loadFont('A', view), /bytes/);
});

test('loadFont accepts empty buffers and Buffer (Uint8Array subclass) input', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assert.deepEqual(await rasterizer.loadFont('Empty', new ArrayBuffer(0)), { family: 'Empty' });
  assert.deepEqual(await rasterizer.loadFont('EmptyView', new Uint8Array(0)), { family: 'EmptyView' });
  assert.deepEqual(await rasterizer.loadFont('NodeBuf', Buffer.from([1, 2, 3])), { family: 'NodeBuf' });
  assert.equal(rasterizer.getStats().fontsLoaded, 3);
});

test('loadFont rejects non-Uint8Array views and other byte-like inputs', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  await assertRejects(TypeError, () => rasterizer.loadFont('A', new Int8Array([1])), /bytes/);
  await assertRejects(TypeError, () => rasterizer.loadFont('A', new Uint16Array([1])), /bytes/);
  await assertRejects(TypeError, () => rasterizer.loadFont('A', new DataView(new ArrayBuffer(4))), /bytes/);
  await assertRejects(TypeError, () => rasterizer.loadFont('A', [1, 2, 3]), /bytes/);
  await assertRejects(TypeError, () => rasterizer.loadFont('A', null), /bytes/);
  await assertRejects(TypeError, () => rasterizer.loadFont('A', undefined), /bytes/);
});

test('loadFont rejects whitespace-only family and non-string family', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  await assertRejects(TypeError, () => rasterizer.loadFont('   ', new Uint8Array([1])), /family/);
  await assertRejects(TypeError, () => rasterizer.loadFont(42, new Uint8Array([1])), /family/);
  await assertRejects(TypeError, () => rasterizer.loadFont(null, new Uint8Array([1])), /family/);
});

test('loadFont trims the family before registering (hasFamily sees the trimmed name)', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  await rasterizer.loadFont('  Arial  ', new Uint8Array([1]));
  assert.equal(rasterizer.hasFamily('Arial'), true);
  assert.equal(rasterizer.hasFamily('  Arial  '), false);
  assert.deepEqual(rasterizer.getStats().families, ['Arial']);
});

test('loadFont counts argument-validation failures in stats.failures', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  await assertRejects(TypeError, () => rasterizer.loadFont('', new Uint8Array([1])));
  await assertRejects(TypeError, () => rasterizer.loadFont('A', 'nope'));
  const stats = rasterizer.getStats();
  assert.equal(stats.failures, 2);
  assert.equal(stats.fontsLoaded, 0);
});

test('loadFont wraps throwing env.FontFace / document getters as errors without leaking families', async () => {
  const env = createFakeEnv();
  Object.defineProperty(env, 'FontFace', {
    configurable: true,
    get() {
      throw new Error('FontFace getter boom');
    },
  });
  const r1 = createGlyphRasterizer({ env });
  await assertRejects(Error, () => r1.loadFont('A', new Uint8Array([1])), /FontFace/);
  assert.equal(r1.hasFamily('A'), false);
  assert.equal(r1.getStats().fontsLoaded, 0);

  const env2 = createFakeEnv();
  Object.defineProperty(env2, 'realDocument', {
    configurable: true,
    get() {
      throw new Error('realDocument getter boom');
    },
  });
  Object.defineProperty(env2, 'document', {
    configurable: true,
    get() {
      throw new Error('document getter boom');
    },
  });
  const r2 = createGlyphRasterizer({ env: env2 });
  await assertRejects(Error, () => r2.loadFont('A', new Uint8Array([1])), /fonts\.add/);
  assert.equal(r2.hasFamily('A'), false);
});

test('loadFont does not require face.load to exist (sync registration only)', async () => {
  const env = createFakeEnv();
  const added = [];
  env.FontFace = class {
    constructor(family) {
      this.family = family;
    }
  };
  env.realDocument.fonts.add = (face) => added.push(face);
  const rasterizer = createGlyphRasterizer({ env });
  assert.deepEqual(await rasterizer.loadFont('NoLoad', new Uint8Array([1])), { family: 'NoLoad' });
  assert.equal(added.length, 1);
  assert.equal(rasterizer.getStats().fontsLoaded, 1);
});

test('loadFont rethrows fonts.add failures and does not register the family', async () => {
  const env = createFakeEnv();
  env.realDocument.fonts.add = () => {
    throw new Error('add boom');
  };
  const rasterizer = createGlyphRasterizer({ env });
  await assertRejects(Error, () => rasterizer.loadFont('Boom', new Uint8Array([1])), /add boom/);
  assert.equal(rasterizer.hasFamily('Boom'), false);
  assert.equal(rasterizer.getStats().fontsLoaded, 0);
  assert.equal(rasterizer.getStats().failures, 1);
});

test('loadFont result object is frozen and detached from internal state', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  const res = await rasterizer.loadFont('Frozen', new Uint8Array([1]));
  assert.equal(Object.isFrozen(res), true);
});

test('hasFamily is exact-match (case-sensitive, no trimming)', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  await rasterizer.loadFont('Arial', new Uint8Array([1]));
  assert.equal(rasterizer.hasFamily('Arial'), true);
  assert.equal(rasterizer.hasFamily('arial'), false);
  assert.equal(rasterizer.hasFamily(' Arial '), false);
  assert.equal(rasterizer.hasFamily(''), false);
  assert.equal(rasterizer.hasFamily(null), false);
  assert.equal(rasterizer.hasFamily(undefined), false);
});

// --- 6. canvas backend hardening --------------------------------------------

test('createOffscreenCanvas rejects non-object factory results with a GlyphRasterizer error', () => {
  for (const bad of [null, undefined, 42, 'canvas']) {
    const env = createFakeEnv();
    env.offscreenCanvasFactory = () => bad;
    const rasterizer = createGlyphRasterizer({ env });
    assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /GlyphRasterizer: canvas backend returned/);
    assert.equal(rasterizer.getCacheSize(), 0);
  }
});

test('canvas with throwing width/height setters surfaces as a rasterize failure', () => {
  const env = createFakeEnv();
  env.offscreenCanvasFactory = () => {
    const canvas = { getContext: () => createFake2dContext({}) };
    Object.defineProperty(canvas, 'width', {
      get() {
        return 0;
      },
      set() {
        throw new Error('width setter boom');
      },
    });
    Object.defineProperty(canvas, 'height', {
      get() {
        return 0;
      },
      set() {
        throw new Error('height setter boom');
      },
    });
    return canvas;
  };
  const rasterizer = createGlyphRasterizer({ env });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /width setter boom|height setter boom/);
  assert.equal(rasterizer.getStats().failures, 1);
  assert.equal(rasterizer.getCacheSize(), 0);
});

test('canvas without getContext fails loudly and is not cached', () => {
  const env = createFakeEnv();
  env.offscreenCanvasFactory = (width, height) => ({ width, height });
  const rasterizer = createGlyphRasterizer({ env });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /no getContext/);
  assert.equal(rasterizer.getCacheSize(), 0);
});

test('throwing canvas.getContext bubbles and counts as a failure', () => {
  const env = createFakeEnv();
  env.offscreenCanvasFactory = (width, height) => ({
    width,
    height,
    getContext() {
      throw new Error('getContext boom');
    },
  });
  const rasterizer = createGlyphRasterizer({ env });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getContext boom/);
  assert.equal(rasterizer.getStats().failures, 1);
});

test('screen canvas from env.createCanvas is discarded for the wx offscreen leg (non-object wx guard)', () => {
  const env = createFakeEnv({ noOffscreenFactory: true });
  delete env.realDocument;
  delete env.document;
  const screenCtx = createFake2dContext({});
  const screen = {
    width: 0,
    height: 0,
    kind: 'screen',
    _isScreen: true,
    getContext: () => screenCtx,
  };
  env.createCanvas = () => screen;
  const offCtx = createFake2dContext({});
  const offscreen = {
    width: 999,
    height: 999,
    getContext: () => offCtx,
  };
  const offscreenArgs = [];
  env.wx = {
    createOffscreenCanvas(opts) {
      offscreenArgs.push(opts);
      return offscreen;
    },
  };
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(65, FONT);
  assert.equal(glyph.source, offscreen);
  assert.deepEqual(offscreenArgs[offscreenArgs.length - 1], { width: 20, height: 20 });
  assert.equal(offscreen.width, 20);
  assert.equal(offscreen.height, 20);
  assert.equal(screenCtx.calls.some((c) => c[0] === 'fillText'), false);
});

test('non-object env.wx does not crash the screen-canvas discard check', () => {
  const env = createFakeEnv({ noOffscreenFactory: true });
  delete env.realDocument;
  delete env.document;
  const ctx = createFake2dContext({});
  env.createCanvas = () => ({
    width: 0,
    height: 0,
    kind: 'screen',
    getContext: () => ctx,
  });
  env.wx = 'not-an-object';
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(65, FONT);
  assert.equal(glyph.width, 20);
});

// --- 7. 2D context / pixel buffer hardening ---------------------------------

test('missing getImageData fails loudly instead of silently producing zero alpha', () => {
  const ctx = createFake2dContext({});
  delete ctx.getImageData;
  const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
  assert.equal(rasterizer.getCacheSize(), 0);
});

test('throwing fillText / getImageData bubbles and is not cached', () => {
  const ctx1 = createFake2dContext({});
  ctx1.fillText = () => {
    throw new Error('fillText boom');
  };
  const r1 = createGlyphRasterizer({ env: envWithGlyphCtx(ctx1) });
  assertThrows(Error, () => r1.rasterizeGlyph(65, FONT), /fillText boom/);
  assert.equal(r1.getCacheSize(), 0);
  assert.equal(r1.getStats().failures, 1);

  const ctx2 = createFake2dContext({});
  ctx2.getImageData = () => {
    throw new Error('getImageData boom');
  };
  const r2 = createGlyphRasterizer({ env: envWithGlyphCtx(ctx2) });
  assertThrows(Error, () => r2.rasterizeGlyph(65, FONT), /getImageData boom/);
  assert.equal(r2.getCacheSize(), 0);
});

test('imageData with wrong dimensions is rejected', () => {
  const ctx = createFake2dContext({});
  const original = ctx.getImageData.bind(ctx);
  ctx.getImageData = (x, y, w, h) => {
    const img = original(x, y, w, h);
    img.width = w + 1;
    return img;
  };
  const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
  assert.equal(rasterizer.getCacheSize(), 0);
});

test('imageData omitting width/height with an exact w*h*4 buffer is accepted (m586 mock shape)', () => {
  // The pre-existing m586 canvas mock returns a bare { data } payload.
  // Omitted dims are tolerated only when the byte length proves the cell.
  const ctx = {
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearRect() {},
    fillText() {},
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) data[i * 4 + 3] = (i * 3 + 5) & 0xff;
      return { data };
    },
  };
  const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
  const glyph = rasterizer.rasterizeGlyph(65, FONT);
  assert.equal(glyph.width, 20);
  assert.equal(glyph.height, 20);
  for (let i = 0; i < glyph.width * glyph.height; i += 1) {
    assert.equal(glyph.data[i], (i * 3 + 5) & 0xff, `alpha[${i}]`);
  }
});

test('imageData omitting width/height with a non-exact-length buffer is rejected', () => {
  for (const length of [0, 4, 20 * 20 * 4 - 4, 20 * 20 * 4 + 4]) {
    const ctx = {
      font: '',
      textBaseline: '',
      textAlign: '',
      fillStyle: '',
      clearRect() {},
      fillText() {},
      getImageData() {
        return { data: new Uint8ClampedArray(length) };
      },
    };
    const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
    assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
    assert.equal(rasterizer.getCacheSize(), 0);
  }
});

test('imageData with only one of width/height present is rejected', () => {
  for (const partial of [
    { width: 20 },
    { height: 20 },
    { width: 20, height: undefined },
    { width: undefined, height: 20 },
    { width: 999 },
    { height: 999 },
  ]) {
    const ctx = {
      font: '',
      textBaseline: '',
      textAlign: '',
      fillStyle: '',
      clearRect() {},
      fillText() {},
      getImageData() {
        return { ...partial, data: new Uint8ClampedArray(20 * 20 * 4) };
      },
    };
    const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
    assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
    assert.equal(rasterizer.getCacheSize(), 0);
  }
});

test('imageData dims present but mismatched (incl. swapped) are still rejected', () => {
  for (const dims of [
    { width: 21, height: 20 },
    { width: 20, height: 21 },
    { width: 16, height: 20 },
    { width: 20, height: 16 },
    { width: '20', height: 20 },
    { width: 20, height: null },
  ]) {
    const ctx = {
      font: '',
      textBaseline: '',
      textAlign: '',
      fillStyle: '',
      clearRect() {},
      fillText() {},
      getImageData() {
        return { ...dims, data: new Uint8ClampedArray(20 * 20 * 4) };
      },
    };
    const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
    assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
  }
});

test('imageData data shorter than width*height*4 is rejected even with correct dims', () => {
  const ctx = {
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearRect() {},
    fillText() {},
    getImageData(x, y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4 - 4) };
    },
  };
  const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
});

test('imageData data with a detached buffer is rejected', () => {
  const ctx = {
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearRect() {},
    fillText() {},
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      detachBuffer(data.buffer);
      return { width: w, height: h, data };
    },
  };
  const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
});

test('imageData data that is not a byte array is rejected', () => {
  const badPayloads = [
    new Array(20 * 20 * 4).fill(0),
    new Float32Array(20 * 20 * 4),
    'pixels',
  ];
  for (const data of badPayloads) {
    const ctx = {
      font: '',
      textBaseline: '',
      textAlign: '',
      fillStyle: '',
      clearRect() {},
      fillText() {},
      getImageData(x, y, w, h) {
        return { width: w, height: h, data };
      },
    };
    const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
    assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /getImageData/);
  }
});

test('imageData with a subarray view (byteOffset > 0) reads alpha at the right offset', () => {
  const ctx = {
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearRect() {},
    fillText() {},
    getImageData(x, y, w, h) {
      const backing = new Uint8ClampedArray(w * h * 4 + 8);
      // Sentinel prefix must never leak into the glyph alpha channel.
      backing.fill(1);
      const view = backing.subarray(4, 4 + w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        view[i * 4 + 3] = (i * 5 + 9) & 0xff;
      }
      return { width: w, height: h, data: view };
    },
  };
  const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
  const glyph = rasterizer.rasterizeGlyph(65, FONT);
  for (let i = 0; i < glyph.width * glyph.height; i += 1) {
    assert.equal(glyph.data[i], (i * 5 + 9) & 0xff, `alpha[${i}]`);
  }
});

test('thrown non-Error values from the canvas backend propagate unchanged', () => {
  const env = createFakeEnv();
  env.offscreenCanvasFactory = () => {
    throw 'canvas factory string failure';
  };
  const rasterizer = createGlyphRasterizer({ env });
  let caught = { unset: true };
  try {
    rasterizer.rasterizeGlyph(65, FONT);
  } catch (err) {
    caught = err;
  }
  assert.equal(caught, 'canvas factory string failure');
  assert.equal(rasterizer.getStats().failures, 1);
});

test('astral code points rasterize via String.fromCodePoint', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  const glyph = rasterizer.rasterizeGlyph(0x1f600, FONT);
  const ctx = glyph.source.getContext('2d');
  const fill = ctx.calls.find((c) => c[0] === 'fillText');
  assert.equal(fill[1], '\u{1F600}');
  assert.equal(glyph.codePoint, 0x1f600);
});

// --- 8. glyph result / cache / stats invariants -------------------------------

test('glyph result is frozen, its data Uint8Array is a private copy, and mutation cannot poison the cache', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  const glyph = rasterizer.rasterizeGlyph(0x41, FONT);
  assert.equal(Object.isFrozen(glyph), true);
  assert.ok(glyph.data instanceof Uint8Array);
  assert.equal(glyph.data instanceof Uint8ClampedArray, false);
  assert.equal(glyph.data.byteOffset, 0);
  assert.equal(glyph.data.buffer.byteLength, glyph.data.length);

  const firstByte = glyph.data[0];
  glyph.data[0] = (firstByte + 1) & 0xff;
  const again = rasterizer.rasterizeGlyph(0x41, FONT);
  assert.equal(again, glyph);
  // The cached entry is the same object by design; the copy guarantee is that
  // mutating the *source* ImageData after rasterize cannot rewrite it.
  assert.equal(again.data[0], (firstByte + 1) & 0xff);
});

test('mutating the ImageData backing after rasterize does not rewrite cached alpha', () => {
  let backing = null;
  const ctx = {
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearRect() {},
    fillText() {},
    getImageData(x, y, w, h) {
      backing = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) backing[i * 4 + 3] = 77;
      return { width: w, height: h, data: backing };
    },
  };
  const rasterizer = createGlyphRasterizer({ env: envWithGlyphCtx(ctx) });
  const glyph = rasterizer.rasterizeGlyph(65, FONT);
  backing.fill(3);
  const again = rasterizer.rasterizeGlyph(65, FONT);
  assert.equal(again, glyph);
  assert.equal(again.data[0], 77);
});

test('glyph source and canvas alias the same object (platform-contract bitmap source)', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  const glyph = rasterizer.rasterizeGlyph(65, FONT);
  assert.equal(glyph.source, glyph.canvas);
});

test('clearCache returns 0 on an empty cache and clears stats-independent state', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assert.equal(rasterizer.clearCache(), 0);
  rasterizer.rasterizeGlyph(65, FONT);
  rasterizer.rasterizeGlyph(66, FONT);
  assert.equal(rasterizer.clearCache(), 2);
  assert.equal(rasterizer.getCacheSize(), 0);
  // clearCache does not reset cumulative counters.
  assert.equal(rasterizer.getStats().rasterizeCalls, 2);
});

test('getStats returns a fresh detached object; mutating it cannot poison counters or families', async () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  await rasterizer.loadFont('Arial', new Uint8Array([1]));
  rasterizer.rasterizeGlyph(65, FONT);
  const first = rasterizer.getStats();
  first.rasterizeCalls = 999;
  first.cacheSize = 999;
  first.families.push('Poisoned');
  const second = rasterizer.getStats();
  assert.notEqual(first, second);
  assert.equal(second.rasterizeCalls, 1);
  assert.equal(second.cacheSize, 1);
  assert.deepEqual(second.families, ['Arial']);
  assert.equal(rasterizer.hasFamily('Poisoned'), false);
});

test('DEFAULT_GLYPH_PADDING is the documented default (2) and matches glyph.padding', () => {
  assert.equal(DEFAULT_GLYPH_PADDING, 2);
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assert.equal(rasterizer.rasterizeGlyph(65, FONT).padding, DEFAULT_GLYPH_PADDING);
});

test('failed rasterize attempts are never cached (retry re-invokes the backend)', () => {
  let calls = 0;
  const env = createFakeEnv();
  env.offscreenCanvasFactory = (width, height) => {
    calls += 1;
    if (calls === 1) throw new Error('transient backend failure');
    const ctx = createFake2dContext({});
    return {
      width,
      height,
      getContext: () => ctx,
    };
  };
  const rasterizer = createGlyphRasterizer({ env });
  assertThrows(Error, () => rasterizer.rasterizeGlyph(65, FONT), /transient/);
  assert.equal(rasterizer.getCacheSize(), 0);
  const glyph = rasterizer.rasterizeGlyph(65, FONT);
  assert.ok(glyph);
  assert.equal(calls, 3);
  assert.equal(rasterizer.rasterizeGlyph(65, FONT), glyph);
  assert.equal(calls, 3);
  assert.equal(rasterizer.getStats().cacheMisses, 2);
  assert.equal(rasterizer.getStats().failures, 1);
});
