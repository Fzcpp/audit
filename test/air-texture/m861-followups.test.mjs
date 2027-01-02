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

function assertCodedCause(code, causeMessage) {
  return (err) => {
    assert.equal(err.code, code);
    let cur = err;
    while (cur) {
      if (cur.message && String(cur.message).includes(causeMessage)) return true;
      cur = cur.cause;
    }
    assert.fail(`expected cause chain to include ${causeMessage}, got ${err.message}`);
  };
}

test('M861 texture-manager resolveRecord fails closed on a throwing texId getter, single-read pinned', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const t = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });

  const evil = {};
  Object.defineProperty(evil, 'texId', { get() { throw new Error('texId getter boom'); } });
  for (const op of [
    () => tm.has(evil),
    () => tm.release(evil),
    () => tm.getTextureHandle(evil),
    () => tm.getTextureInfo(evil),
    () => tm.bindTexture(evil),
    () => tm.updateSubTexture(evil, { width: 1, height: 1, data: new Uint8Array(4) }),
  ]) {
    assert.throws(op, assertCodedCause('ERR_AIR_TEXTURE_LOOKUP_READ', 'texId getter boom'));
  }
  assert.throws(() => tm.acquire(evil), assertCodedCause('ERR_AIR_TEXTURE_OPTION_READ', 'texId getter boom'));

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

  // acquire() create-options classification reads width via readOption (fail-closed).
  const opts = {};
  Object.defineProperty(opts, 'texId', { value: undefined });
  Object.defineProperty(opts, 'width', { get() { throw new Error('width getter boom'); } });
  assert.throws(() => tm.acquire(opts), assertCodedCause('ERR_AIR_TEXTURE_OPTION_READ', 'width getter boom'));
});

test('M861 texture-manager constructor fails closed on throwing options/gl getters with coded causes', () => {
  const glOpts = {};
  Object.defineProperty(glOpts, 'gl', { get() { throw new Error('gl getter boom'); } });
  assert.throws(() => createTextureManager(glOpts), assertCodedCause('ERR_AIR_TEXTURE_OPTION_READ', 'gl getter boom'));

  const gl = createMockGL();
  Object.defineProperty(gl, 'createTexture', { get() { throw new Error('gl createTexture getter boom'); } });
  assert.throws(
    () => createTextureManager({ gl }),
    assertCodedCause('ERR_AIR_TEXTURE_GL_METHOD_READ', 'gl createTexture getter boom'),
  );

  const gl2 = createMockGL();
  Object.defineProperty(gl2, 'TEXTURE_2D', { get() { throw new Error('const boom'); } });
  assert.throws(() => createTextureManager({ gl: gl2 }), assertCodedCause('ERR_AIR_TEXTURE_GL_ENUM_READ', 'const boom'));

  const budgetOpts = { gl: createMockGL() };
  Object.defineProperty(budgetOpts, 'maxTextureBytes', { get() { throw new Error('budget getter boom'); } });
  assert.throws(() => createTextureManager(budgetOpts), assertCodedCause('ERR_AIR_TEXTURE_OPTION_READ', 'budget getter boom'));
});

test('M861 texture-manager optional GL method getters fail closed with typed errors', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const t = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });
  const other = tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) });

  Object.defineProperty(gl, 'getParameter', {
    configurable: true,
    get() { throw new Error('getParameter getter boom'); },
  });
  assert.throws(() => tm.bindTexture(t), (err) => err && (err.code === 'ERR_AIR_TEXTURE_GL_METHOD_READ' || err.code === 'ERR_AIR_TEXTURE_TRACKED_READ'));

  Object.defineProperty(gl, 'activeTexture', {
    configurable: true,
    get() { throw new Error('activeTexture getter boom'); },
  });
  assert.throws(() => tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }), (err) => err && (err.code === 'ERR_AIR_TEXTURE_GL_METHOD_READ' || err.code === 'ERR_AIR_TEXTURE_TRACKED_READ'));

  Object.defineProperty(gl, 'pixelStorei', {
    configurable: true,
    get() { throw new Error('pixelStorei getter boom'); },
  });
  assert.throws(() => tm.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }), (err) => err && (err.code === 'ERR_AIR_TEXTURE_GL_METHOD_READ' || err.code === 'ERR_AIR_TEXTURE_TRACKED_READ'));
  assert.equal(tm.has(other), true);
});

test('M861 texture-manager error formatting fails closed on unstringifiable values', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  assert.equal(tm.has(evilToString()), false);
  assert.throws(() => tm.bindTexture(evilToString()), assertCodedCause('ERR_AIR_TEXTURE_DESCRIBE_VALUE', 'toString boom'));
  assert.throws(
    () => tm.createTexture({ width: evilToString(), height: 2 }),
    assertCodedCause('ERR_AIR_TEXTURE_DESCRIBE_VALUE', 'toString boom'),
  );
});

test('M861 uploader keyed reads fail closed on unstringifiable src/page values', () => {
  const mgr = {
    _next: 0,
    createTexture() { this._next += 1; return this._next; },
    release() {},
    updateSubTexture() {},
    getTextureHandle() { return {}; },
  };
  const uploader = createImageResourceUploader({ textureManager: mgr });
  uploader.upload('a.png', { width: 2, height: 2, source: {} });

  for (const op of [
    () => uploader.getTextureHandle(evilToString()),
    () => uploader.get(evilToString()),
    () => uploader.has(evilToString()),
    () => uploader.getEntry(evilToString()),
    () => uploader.release(evilToString()),
  ]) {
    assert.throws(op, /toString boom/);
  }

  for (const op of [
    () => uploader.releasePage(evilToString()),
    () => uploader.updateImageTexture(evilToString()),
  ]) {
    assert.throws(op, /toString boom/, 'unstringifiable page token fails closed on stringification');
  }
});

test('M861 uploader constructor propagates throwing options getters', () => {
  const tmOpts = {};
  Object.defineProperty(tmOpts, 'textureManager', { get() { throw new Error('tm getter boom'); } });
  assert.throws(() => createImageResourceUploader(tmOpts), /tm getter boom/);

  for (const [name, boomMsg] of [
    ['startPage', 'startPage getter boom'],
    ['maxEntries', 'maxEntries getter boom'],
    ['maxTextureBytes', 'maxTextureBytes getter boom'],
  ]) {
    const opts = {};
    Object.defineProperty(opts, name, { get() { throw new Error(boomMsg); } });
    assert.throws(() => createImageResourceUploader(opts), new RegExp(boomMsg));
  }

  const glOpts = {};
  Object.defineProperty(glOpts, 'gl', { get() { throw new Error('gl getter boom'); } });
  assert.throws(() => createImageResourceUploader(glOpts), /gl getter boom/);
});

test('M861 uploader subscribeToDoc propagates a throwing onDirtyBatch getter', () => {
  const mgr = {
    _next: 0,
    createTexture() { this._next += 1; return this._next; },
    release() {},
    updateSubTexture() {},
    getTextureHandle() { return {}; },
  };
  const doc = { imageCache: new Map(), getDecodedImage: () => null };
  Object.defineProperty(doc, 'onDirtyBatch', { get() { throw new Error('onDirtyBatch getter boom'); } });

  assert.throws(() => createImageResourceUploader({ textureManager: mgr, doc }), /onDirtyBatch getter boom/);
  const late = createImageResourceUploader({ textureManager: mgr });
  assert.throws(() => late.attachDoc(doc), /onDirtyBatch getter boom/);
});

test('M861 uploader records hostile dimension coercion failures with coded cause', () => {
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
    (err) => err && err.code === 'ERR_AIR_TEXTURE_IMAGE_UPLOAD' && err.cause && err.cause.message === 'toString boom',
  );
  assert.equal(uploader.getError('a.png').code, 'ERR_AIR_TEXTURE_IMAGE_UPLOAD');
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

test('M861-P2 constructor coercions of hostile returned values fail closed with typed causes', () => {
  const gl = createMockGL();
  assert.throws(
    () => createTextureManager({ gl, maxTextureBytes: evilCoerce() }),
    assertCodedCause('ERR_AIR_TEXTURE_OPTION_NUMBER', 'coerce boom'),
  );

  for (const name of ['startPage', 'maxEntries', 'maxTextureBytes', 'filter', 'wrap']) {
    assert.throws(
      () => createImageResourceUploader({ [name]: evilCoerce() }),
      /coerce boom/,
      `${name} coercion failure propagates cause message`,
    );
  }

  assert.throws(
    () => createGlyphPageAllocator({ width: 8, height: 8, format: evilCoerce() }),
    (err) => err instanceof RangeError && err.code === 'GLYPH_PAGE_FORMAT_INVALID' && /unsupported format/.test(err.message) && err.cause && err.cause.message === 'coerce boom',
  );

  const tm = createTextureManager({ gl });
  for (const opt of ['format', 'filter', 'wrap']) {
    assert.throws(
      () => tm.createTexture({ width: 2, height: 2, [opt]: evilCoerce() }),
      assertCodedCause('ERR_AIR_TEXTURE_OPTION_STRING', 'coerce boom'),
      `createTexture ${opt} coercion failure is a typed option-string error`,
    );
  }
});

test('M861-P2 pixelStorei getter is read once per normalize and called on gl', () => {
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
  assert.equal(tm.has(t), true);
  assert.equal(reads, 1, 'pixelStorei read once per unpack pin section');
  assert.equal(gl.callsTo('pixelStorei').length, 5);

  const gl2 = createMockGL();
  Object.defineProperty(gl2, 'pixelStorei', {
    configurable: true,
    get() { throw new Error('pixelStorei getter boom'); },
  });
  const tm2 = createTextureManager({ gl: gl2 });
  assert.throws(() => tm2.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }), assertCodedCause('ERR_AIR_TEXTURE_GL_METHOD_READ', 'pixelStorei getter boom'));
});

test('M861-P2 deleteTexture/getParameter getters are read once per operation and called on gl', () => {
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
  assert.equal(tm.release(t), true);
  assert.equal(deleteReads, 1);
  assert.equal(tm.has(t), false);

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
  assert.throws(
    () => tm2.createTexture({ width: 2, height: 2, data: new Uint8Array(16) }),
    assertCodedCause('ERR_AIR_TEXTURE_GL_METHOD_READ', 'getParameter flip boom'),
  );
  assert.ok(paramReads > 1, 'createTexture fails closed when getParameter getter throws on read');
});
