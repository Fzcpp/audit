import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL } from './helpers.mjs';

// M861 follow-ups after M829/M800. Each test pins a residual hostile-getter /
// unformattable-value leak the M829/M800 suites left open (verified by
// mutation: disabling the fix turns the named assertion red).

function evilToString() {
  return { toString() { throw new Error('toString boom'); } };
}

function evilCoerce() {
  // Throws on every implicit conversion path: String(), Number() and
  // Symbol.toPrimitive lowercasing all invoke one of these.
  return {
    toString() { throw new Error('coerce boom'); },
    valueOf() { throw new Error('coerce boom'); },
    [Symbol.toPrimitive]() { throw new Error('coerce boom'); },
  };
}

test('M861 texture-manager resolveRecord survives a throwing texId getter as unknown, single-read pinned', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const t = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });

  const evil = {};
  Object.defineProperty(evil, 'texId', { get() { throw new Error('texId getter boom'); } });
  assert.equal(tm.has(evil), false, 'has() resolves unknown instead of leaking the getter');
  assert.equal(tm.release(evil), false, 'release() is a no-op for an unresolvable identity');
  for (const op of [
    () => tm.getTextureHandle(evil),
    () => tm.getTextureInfo(evil),
    () => tm.acquire(evil),
    () => tm.bindTexture(evil),
    () => tm.updateSubTexture(evil, { width: 1, height: 1, data: new Uint8Array(4) }),
  ]) {
    assert.throws(op, /unknown texture/, 'lookup ops surface the documented unknown-texture error');
  }

  // Single-read pin: a flip-flopping texId getter (valid once, then throws)
  // still resolves the live texture exactly once per call.
  let reads = 0;
  const flip = {};
  Object.defineProperty(flip, 'texId', {
    get() {
      reads += 1;
      if (reads > 1) throw new Error('second read boom');
      return t;
    },
  });
  assert.equal(tm.has(flip), true);
  assert.equal(reads, 1, 'texId is read at most once per lookup');

  // acquire() create-options classification is guarded the same way: a
  // width getter that throws must not escape as the raw getter error.
  const opts = {};
  Object.defineProperty(opts, 'texId', { value: undefined });
  Object.defineProperty(opts, 'width', { get() { throw new Error('width getter boom'); } });
  assert.throws(() => tm.acquire(opts), /unknown texture/);
});

test('M861 texture-manager constructor rejects throwing options/gl getters with documented errors', () => {
  const glOpts = {};
  Object.defineProperty(glOpts, 'gl', { get() { throw new Error('gl getter boom'); } });
  assert.throws(() => createTextureManager(glOpts), /options\.gl must be a WebGL2 context/);

  const gl = createMockGL();
  Object.defineProperty(gl, 'createTexture', { get() { throw new Error('gl createTexture getter boom'); } });
  assert.throws(
    () => createTextureManager({ gl }),
    /gl\.createTexture must be a function/,
  );

  const gl2 = createMockGL();
  Object.defineProperty(gl2, 'TEXTURE_2D', { get() { throw new Error('const boom'); } });
  const tm = createTextureManager({ gl: gl2 });
  const t = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.has(t), true, 'a throwing GL constant getter degrades to the fallback constant');

  const budgetOpts = { gl: createMockGL() };
  Object.defineProperty(budgetOpts, 'maxTextureBytes', { get() { throw new Error('budget getter boom'); } });
  assert.throws(() => createTextureManager(budgetOpts), /maxTextureBytes must be a non-negative number/);
});

test('M861 texture-manager optional GL method getters degrade like missing methods', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const t = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });

  const other = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  Object.defineProperty(gl, 'getParameter', {
    configurable: true,
    get() { throw new Error('getParameter getter boom'); },
  });
  assert.equal(tm.bindTexture(t), true, 'bind works through fallback tracking');
  assert.equal(tm.getStats().boundTexId, t);
  assert.equal(tm.has(other), true);

  Object.defineProperty(gl, 'activeTexture', {
    configurable: true,
    get() { throw new Error('activeTexture getter boom'); },
  });
  const t2 = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.has(t2), true, 'unit-0 create degrades to a direct run, like a missing activeTexture');
  assert.throws(
    () => tm.bindTexture(t, 1),
    (err) => err && err.code === 'ERR_AIR_TEXTURE_NO_ACTIVE_TEXTURE',
  );

  Object.defineProperty(gl, 'pixelStorei', {
    configurable: true,
    get() { throw new Error('pixelStorei getter boom'); },
  });
  const t3 = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.has(t3), true, 'a throwing pixelStorei getter skips unpack normalization');
});

test('M861 texture-manager error formatting survives unstringifiable values', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  assert.equal(tm.has(evilToString()), false);
  assert.throws(() => tm.bindTexture(evilToString()), /unknown texture/);
  assert.throws(
    () => tm.createTexture({ width: evilToString(), height: 2 }),
    (err) => err instanceof RangeError && /width/.test(err.message),
  );
});

test('M861 uploader keyed reads survive unstringifiable src/page values', () => {
  const mgr = {
    _next: 0,
    createTexture() { this._next += 1; return this._next; },
    release() {},
    updateSubTexture() {},
    getTextureHandle() { return {}; },
  };
  const uploader = createImageResourceUploader({ textureManager: mgr });
  uploader.upload('a.png', { width: 2, height: 2, source: {} });

  assert.equal(uploader.getTextureHandle(evilToString()), null);
  assert.equal(uploader.get(evilToString()), undefined);
  assert.equal(uploader.has(evilToString()), false);
  assert.equal(uploader.getEntry(evilToString()), undefined);
  assert.equal(uploader.release(evilToString()), false);

  for (const op of [
    () => uploader.releasePage(evilToString()),
    () => uploader.updateImageTexture(evilToString()),
  ]) {
    assert.throws(
      op,
      (err) => err && err.code === 'ERR_AIR_TEXTURE_IMAGE_UNKNOWN_PAGE',
      'malformed page tokens keep the structured UNKNOWN_PAGE contract',
    );
  }
});

test('M861 uploader constructor rejects throwing options getters with documented errors', () => {
  const tmOpts = {};
  Object.defineProperty(tmOpts, 'textureManager', { get() { throw new Error('tm getter boom'); } });
  assert.throws(
    () => createImageResourceUploader(tmOpts),
    /options\.textureManager must provide createTexture/,
  );

  for (const [name, pattern] of [
    ['startPage', /startPage must be/],
    ['maxEntries', /maxEntries must be/],
    ['maxTextureBytes', /maxTextureBytes must be/],
  ]) {
    const opts = {};
    Object.defineProperty(opts, name, { get() { throw new Error(`${name} getter boom`); } });
    assert.throws(() => createImageResourceUploader(opts), pattern);
  }

  // A throwing gl getter degrades to "no gl": construction succeeds and the
  // first upload records the missing-manager failure per src.
  const glOpts = {};
  Object.defineProperty(glOpts, 'gl', { get() { throw new Error('gl getter boom'); } });
  const uploader = createImageResourceUploader(glOpts);
  assert.throws(() => uploader.upload('a.png', { width: 1, height: 1, source: {} }), /textureManager or gl is required/);
  assert.match(uploader.getError('a.png').message, /textureManager or gl is required/);
});

test('M861 uploader subscribeToDoc tolerates a throwing onDirtyBatch getter', () => {
  const mgr = {
    _next: 0,
    createTexture() { this._next += 1; return this._next; },
    release() {},
    updateSubTexture() {},
    getTextureHandle() { return {}; },
  };
  const doc = { imageCache: new Map(), getDecodedImage: () => null };
  Object.defineProperty(doc, 'onDirtyBatch', { get() { throw new Error('onDirtyBatch getter boom'); } });

  const uploader = createImageResourceUploader({ textureManager: mgr, doc });
  uploader.upload('a.png', { width: 2, height: 2, source: {} });
  assert.equal(uploader.has('a.png'), true, 'construction with a hostile doc still uploads');

  const late = createImageResourceUploader({ textureManager: mgr });
  late.attachDoc(doc);
  late.upload('b.png', { width: 2, height: 2, source: {} });
  assert.equal(late.has('b.png'), true, 'attachDoc with a hostile doc still uploads');
});

test('M861 uploader records structured DIMS for uncoercible / hostile dimensions', () => {
  const mgr = {
    _next: 0,
    createTexture() { this._next += 1; return this._next; },
    release() {},
    updateSubTexture() {},
    getTextureHandle() { return {}; },
  };
  const uploader = createImageResourceUploader({ textureManager: mgr });

  assert.throws(
    () => uploader.upload('a.png', { width: evilToString(), height: 2, source: {} }),
    (err) => err && err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS',
  );
  assert.equal(uploader.getError('a.png').code, 'ERR_AIR_TEXTURE_IMAGE_DIMS');
  assert.equal(uploader.has('a.png'), false);

  // A decoded entry whose width getter throws during normalization is
  // recorded per src with the getter's own error (M750 contract), and the
  // error-formatting path itself must not re-throw the getter (M861).
  const hostile = { height: 2, source: {} };
  Object.defineProperty(hostile, 'width', { get() { throw new Error('width getter boom'); } });
  assert.throws(() => uploader.upload('b.png', hostile), /width getter boom/);
  assert.match(uploader.getError('b.png').message, /width getter boom/);
  assert.equal(uploader.has('b.png'), false);
});

test('M861 registry constructor and load() survive hostile option/identity values', async () => {
  const tmOpts = {};
  Object.defineProperty(tmOpts, 'textureManager', { get() { throw new Error('tm getter boom'); } });
  assert.throws(
    () => createImageRegistry(tmOpts),
    /options\.textureManager with createTexture is required/,
  );

  const decodeOpts = { textureManager: { createTexture() { return 1; }, release() {} } };
  Object.defineProperty(decodeOpts, 'decodeImageBytes', { get() { throw new Error('decode getter boom'); } });
  assert.throws(() => createImageRegistry(decodeOpts), (err) => err && err.name === 'ImageRegistryError' && err.code === 'ERR_AIR_TEXTURE_INVALID_OPTION');
  const registry = createImageRegistry({ textureManager: { createTexture() { return 1; }, release() {} } });
  registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await assert.rejects(registry.load('r'), /decodeImageBytes is required/);

  let promise;
  assert.doesNotThrow(() => { promise = registry.load(evilToString()); });
  await assert.rejects(promise, /unregistered resource/);
});

test('M861 glyph-page constructor and alloc survive hostile option values', () => {
  const widthOpts = { height: 8 };
  Object.defineProperty(widthOpts, 'width', { get() { throw new Error('width getter boom'); } });
  assert.throws(() => createGlyphPageAllocator(widthOpts), /width/);

  const formatOpts = { width: 8, height: 8 };
  Object.defineProperty(formatOpts, 'format', { get() { throw new Error('format getter boom'); } });
  assert.throws(() => createGlyphPageAllocator(formatOpts), /format/);

  const page = createGlyphPageAllocator({ width: 16, height: 16 });
  assert.throws(
    () => page.alloc({ width: evilToString(), height: 2 }),
    (err) => err instanceof RangeError && /width/.test(err.message),
  );
  assert.equal(page.getStats().allocated, 0, 'a rejected alloc leaves the cursor untouched');
});

test('M861-P2 constructor coercions of hostile returned values fail with documented errors', () => {
  // Review round 2 (P2): the guarded option read only covers the getter;
  // Number()/String() coercion of a returned hostile object must not leak
  // the raw toString/valueOf throw either.
  const gl = createMockGL();
  assert.throws(
    () => createTextureManager({ gl, maxTextureBytes: evilCoerce() }),
    (err) => err instanceof RangeError && /maxTextureBytes must be a non-negative number/.test(err.message),
  );

  for (const [name, pattern] of [
    ['startPage', /startPage must be/],
    ['maxEntries', /maxEntries must be/],
    ['maxTextureBytes', /maxTextureBytes must be/],
  ]) {
    assert.throws(
      () => createImageResourceUploader({ [name]: evilCoerce() }),
      (err) => err instanceof RangeError && pattern.test(err.message),
      `${name} coercion failure is the documented RangeError`,
    );
  }
  assert.throws(
    () => createImageResourceUploader({ filter: evilCoerce() }),
    (err) => err instanceof RangeError && /unsupported filter/.test(err.message),
  );
  assert.throws(
    () => createImageResourceUploader({ wrap: evilCoerce() }),
    (err) => err instanceof RangeError && /unsupported wrap/.test(err.message),
  );

  assert.throws(
    () => createGlyphPageAllocator({ width: 8, height: 8, format: evilCoerce() }),
    (err) => err instanceof RangeError && /unsupported format/.test(err.message),
  );

  // Same coercion guard on the per-create format/filter/wrap options.
  const tm = createTextureManager({ gl });
  for (const [opt, pattern] of [
    ['format', /unsupported format/],
    ['filter', /unsupported filter/],
    ['wrap', /unsupported wrap/],
  ]) {
    assert.throws(
      () => tm.createTexture({ width: 2, height: 2, [opt]: evilCoerce() }),
      (err) => err instanceof RangeError && pattern.test(err.message),
      `createTexture ${opt} coercion failure is the documented RangeError`,
    );
  }
});

test('M861-P2 flip-flopping pixelStorei getter is read once per normalize, cached and called on gl', () => {
  const gl = createMockGL();
  const origPixelStorei = gl.pixelStorei;
  let reads = 0;
  Object.defineProperty(gl, 'pixelStorei', {
    configurable: true,
    get() {
      reads += 1;
      if (reads > 1) throw new Error('pixelStorei flip boom');
      return origPixelStorei;
    },
  });
  const tm = createTextureManager({ gl });
  const t = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm.has(t), true, 'createTexture survives a flip-flopping pixelStorei getter');
  assert.equal(reads, 1, 'pixelStorei is read exactly once per normalization');
  assert.equal(gl.callsTo('pixelStorei').length, 5, 'cached fn still pins all five unpack states');

  // Permanently-throwing getter still degrades like a missing method.
  const gl2 = createMockGL();
  Object.defineProperty(gl2, 'pixelStorei', {
    configurable: true,
    get() { throw new Error('pixelStorei getter boom'); },
  });
  const tm2 = createTextureManager({ gl: gl2 });
  const t2 = tm2.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm2.has(t2), true);
});

test('M861-P2 flip-flopping deleteTexture/getParameter getters are read once and called on gl', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const t = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });

  const origDelete = gl.deleteTexture;
  let deleteReads = 0;
  Object.defineProperty(gl, 'deleteTexture', {
    configurable: true,
    get() {
      deleteReads += 1;
      if (deleteReads > 1) throw new Error('deleteTexture flip boom');
      return origDelete;
    },
  });
  assert.equal(tm.release(t), true, 'release survives a flip-flopping deleteTexture getter');
  assert.equal(deleteReads, 1, 'deleteTexture is read exactly once per destroy');
  assert.equal(tm.has(t), false);

  // getParameter: first read (typeof check) valid, second read throws.
  // The cached .call(gl, ...) form must use the first read, not re-read.
  const gl2 = createMockGL();
  const tm2 = createTextureManager({ gl: gl2 });
  const origParam = gl2.getParameter;
  let paramReads = 0;
  Object.defineProperty(gl2, 'getParameter', {
    configurable: true,
    get() {
      paramReads += 1;
      if (paramReads > 1) throw new Error('getParameter flip boom');
      return origParam;
    },
  });
  const t2 = tm2.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  assert.equal(tm2.has(t2), true, 'bind during create survives a flip-flopping getParameter getter');
  assert.equal(tm2.bindTexture(t2, 1), true, 'non-zero bind still works with the cached getParameter');
});
