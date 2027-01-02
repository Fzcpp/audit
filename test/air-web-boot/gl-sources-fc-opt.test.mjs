import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as current from '../../src/air-web-boot/gl-sources.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

function makeVirtualCanvas() {
  return {
    tagName: 'CANVAS',
    localName: 'canvas',
    _attrs: new Map(),
    getContext() { return null; },
  };
}

function makeGl() {
  const calls = [];
  const gl = { calls };
  for (const method of current.GL_SOURCE_UPLOAD_METHODS) {
    gl[method] = function (...args) {
      calls.push({ method, args });
      return 'native-ok';
    };
  }
  return gl;
}

test('ADR-037 GLSRCFC: file hygiene, explicit export surface/arity and glSourceArgIndex overload table', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const currentText = readFileSync(new URL('../../src/air-web-boot/gl-sources.mjs', import.meta.url), 'utf8');
  assert.equal(currentText.includes('\r'), false, 'source uses pure LF');
  assert.equal(/catch\s*\{/.test(currentText), false, 'no bare optional catch binding swallows remain');
  assert.equal(currentText.includes('node:'), false, 'no node: imports in pure leaf');

  assert.deepEqual(Object.keys(current).sort(), [
    'GL_SOURCE_UPLOAD_METHODS',
    'glSourceArgIndex',
    'installGlSourceUnwrap',
    'resolveGlUploadSource',
  ]);
  assert.deepEqual([...current.GL_SOURCE_UPLOAD_METHODS], [
    'texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D',
  ]);
  assert.equal(Object.isFrozen(current.GL_SOURCE_UPLOAD_METHODS), true);
  assert.equal(current.glSourceArgIndex.length, 2);
  assert.equal(current.resolveGlUploadSource.length, 2);
  assert.equal(current.installGlSourceUnwrap.length, 2);

  const cases = [
    ['texImage2D', 6, 5],
    ['texImage2D', 9, 8],
    ['texImage2D', 12, 8],
    ['texImage2D', 5, -1],
    ['texImage2D', 7, -1],
    ['texSubImage2D', 7, 6],
    ['texSubImage2D', 9, 8],
    ['texSubImage2D', 10, -1],
    ['texImage3D', 10, 9],
    ['texImage3D', 11, 9],
    ['texImage3D', 9, -1],
    ['texSubImage3D', 11, 10],
    ['texSubImage3D', 12, 10],
    ['texSubImage3D', 10, -1],
    ['drawArrays', 4, -1],
    ['texImage2D', -1, -1],
    ['texImage2D', 6.5, -1],
    ['', 6, -1],
  ];
  for (const [method, argc, expected] of cases) {
    assert.equal(current.glSourceArgIndex(method, argc), expected, `${method} argc=${argc}`);
  }
  assert.equal(current.glSourceArgIndex(null, 6), -1);
});

test('ADR-037 GLSRCFC: resolveGlUploadSource resolves host canvas, canvas-gated mint and wrapper fields; pixels bypass backend', () => {
  const virtual = makeVirtualCanvas();
  const host = { tagName: 'CANVAS', __host: true };
  const minted = { tagName: 'CANVAS', __minted: true };
  const inner = makeVirtualCanvas();
  const innerHost = { tagName: 'CANVAS', __innerHost: true };

  const backend = {
    getHostCanvasCalls: [],
    getHostCanvas(src) {
      this.getHostCanvasCalls.push(src);
      if (src === virtual) return host;
      if (src === inner) return innerHost;
      return null;
    },
    getOrCreateHostCanvas(src) {
      assert.equal(src.tagName, 'CANVAS');
      return minted;
    },
  };

  assert.equal(current.resolveGlUploadSource(virtual, backend), host);
  const unmappedVirtual = makeVirtualCanvas();
  assert.equal(current.resolveGlUploadSource(unmappedVirtual, backend), minted, 'canvas-shaped unmapped source mints');
  assert.equal(current.resolveGlUploadSource({ image: inner }, backend), innerHost, 'wrapper .image unwraps via backend');

  const img = { tagName: 'IMG', _attrs: new Map() };
  const beforeProbes = backend.getHostCanvasCalls.length;
  assert.equal(current.resolveGlUploadSource(img, backend), img, 'non-canvas element without getContext is never minted');
  assert.ok(backend.getHostCanvasCalls.length > beforeProbes);

  const pixels = new Uint8Array(16);
  const pixelCalls = [];
  const countingBackend = {
    getHostCanvas(src) { pixelCalls.push(src); return host; },
    getOrCreateHostCanvas(src) { pixelCalls.push(src); return host; },
  };
  assert.equal(current.resolveGlUploadSource(pixels, countingBackend), pixels);
  assert.equal(current.resolveGlUploadSource(null, countingBackend), null);
  assert.equal(current.resolveGlUploadSource(42, countingBackend), 42);
  assert.equal(current.resolveGlUploadSource(virtual, null), virtual);
  assert.equal(pixelCalls.length, 0, 'typed arrays, null and primitives never consult backend');
});

test('ADR-037 GLSRCFC: installed wrapper substitutes host canvas, tracks live stats, is idempotent and passes pixels through', () => {
  const virtual = makeVirtualCanvas();
  const host = { tagName: 'CANVAS', __host: true };
  const gl = makeGl();
  const backend = {
    getHostCanvas(src) { return src === virtual ? host : null; },
  };
  const res = current.installGlSourceUnwrap(gl, backend);
  assert.equal(res.installed, true);
  assert.deepEqual(res.methods, ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D']);
  assert.deepEqual(res.stats, { wrappedCalls: 0, unwrappedSources: 0, backendErrors: 0 });

  assert.equal(current.installGlSourceUnwrap(gl, backend), res, 'reinstall returns stable result record');
  assert.deepEqual(res.methods, ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D']);

  assert.equal(gl.texImage2D(0x0de1, 0, 0x1908, 0x1908, 0x1401, virtual), 'native-ok');
  assert.equal(gl.calls[0].args[5], host);
  assert.deepEqual(res.stats, { wrappedCalls: 1, unwrappedSources: 1, backendErrors: 0 });

  const pixels = new Uint8Array([1, 2, 3, 4]);
  assert.equal(gl.texSubImage2D(0x0de1, 0, 0, 0, 2, 2, 0x1908, 0x1401, pixels), 'native-ok');
  assert.equal(gl.calls[1].args[8], pixels, 'ArrayBufferView forwarded untouched');
  assert.deepEqual(res.stats, { wrappedCalls: 2, unwrappedSources: 1, backendErrors: 0 });
});

test('ADR-037 GLSRCFC: real mutation of backend getHostCanvas to throw fails closed with cause (no fail-open fallback runs)', () => {
  const rootCause = new Error('disposed backend mutation');
  const virtual = makeVirtualCanvas();
  const host = { tagName: 'CANVAS', __host: true };

  let mintCalls = 0;
  const gl = makeGl();
  const backend = {
    getHostCanvas(src) {
      if (src === virtual) throw rootCause;
      return null;
    },
    getOrCreateHostCanvas() {
      mintCalls += 1;
      return host;
    },
  };
  const installed = current.installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  assert.throws(
    () => gl.texImage2D(0x0de1, 0, 0x1908, 0x1908, 0x1401, virtual),
    (err) => err
      && err.name === 'GlSourceUnwrapError'
      && err.code === 'ERR_GL_SOURCE_BACKEND_FAILED'
      && err.cause === rootCause,
  );
  assert.equal(mintCalls, 0, 'mint fallback path is NEVER invoked after backend error');
  assert.equal(gl.calls.length, 0, 'fallback native upload with unverified source is NEVER invoked');
  assert.equal(installed.stats.wrappedCalls, 1);
  assert.equal(installed.stats.unwrappedSources, 0);
});

test('ADR-037 GLSRCFC: hostile getter mutation on wrapper field and source shape throws typed error with cause', () => {
  const getterBoom = new Error('hostile image getter');
  const backend = {
    getHostCanvasCalls: 0,
    getHostCanvas() {
      this.getHostCanvasCalls += 1;
      return null;
    },
  };
  const hostileWrapper = {};
  Object.defineProperty(hostileWrapper, 'image', {
    get() { throw getterBoom; },
    enumerable: true,
  });
  assert.throws(
    () => current.resolveGlUploadSource(hostileWrapper, backend),
    (err) => err && err.code === 'ERR_GL_SOURCE_SOURCE_ACCESS' && err.cause === getterBoom,
  );
  assert.equal(backend.getHostCanvasCalls, 1, 'wrapper probed by getHostCanvas before wrapper-field read, inner never resolved');

  const tagBoom = new Error('hostile tagName getter');
  const hostileCanvas = {};
  Object.defineProperty(hostileCanvas, 'tagName', { get() { throw tagBoom; } });
  assert.throws(
    () => current.resolveGlUploadSource(hostileCanvas, { getOrCreateHostCanvas() { return { minted: true }; } }),
    (err) => err && err.code === 'ERR_GL_SOURCE_SOURCE_ACCESS' && err.cause === tagBoom,
  );
});

test('ADR-037 GLSRCFC: installer fails closed with typed error instead of returning installed:false or skipping broken methods', () => {
  assert.throws(
    () => current.installGlSourceUnwrap(null, { getHostCanvas() {} }),
    (err) => err && err.code === 'ERR_GL_SOURCE_INVALID_CONTEXT',
  );
  assert.throws(
    () => current.installGlSourceUnwrap(makeGl(), {}),
    (err) => err && err.code === 'ERR_GL_SOURCE_INVALID_BACKEND',
  );

  const gl = makeGl();
  const originalDescriptor = Object.getOwnPropertyDescriptor(gl, 'texSubImage2D');
  assert.ok(originalDescriptor.writable);
  Object.defineProperty(gl, 'texSubImage2D', {
    value: originalDescriptor.value,
    writable: false,
    configurable: false,
  });
  assert.throws(
    () => current.installGlSourceUnwrap(gl, { getHostCanvas() { return null; } }),
    (err) => err && err.code === 'ERR_GL_SOURCE_INSTALL_FAILED' && err.cause instanceof TypeError,
  );
  assert.equal(gl.__airGlSourceUnwrapState, undefined, 'failed install never records live unwrap state');

  const sealedGl = Object.preventExtensions(makeGl());
  assert.throws(
    () => current.installGlSourceUnwrap(sealedGl, { getHostCanvas() { return null; } }),
    (err) => err && err.code === 'ERR_GL_SOURCE_INSTALL_FAILED' && Boolean(err.cause),
  );

  const hostileGetHost = {};
  Object.defineProperty(hostileGetHost, 'getHostCanvas', { get() { throw new Error('hostile backend getter'); } });
  assert.throws(
    () => current.installGlSourceUnwrap(makeGl(), hostileGetHost),
    (err) => err && err.code === 'ERR_GL_SOURCE_INSTALL_FAILED' && err.cause && err.cause.message === 'hostile backend getter',
  );

  assert.throws(
    () => current.installGlSourceUnwrap(makeGl(), {}),
    (err) => err && err.code === 'ERR_GL_SOURCE_INVALID_BACKEND',
  );
});
