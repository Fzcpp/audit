import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GL_SOURCE_UPLOAD_METHODS,
  glSourceArgIndex,
  installGlSourceUnwrap,
  resolveGlUploadSource,
} from '../../src/air-web-boot/gl-sources.mjs';

// M1180 regression suite for the boxhead texSubImage2D overload failure. Every test
// here is written against recording fakes so a vacuous pass (backend never consulted,
// original never reached) cannot satisfy the assertions.

function makeVirtualCanvas(id = 'game') {
  return {
    __virtual: true,
    tagName: 'CANVAS',
    localName: 'canvas',
    nodeName: 'CANVAS',
    id,
    width: 64,
    height: 32,
    isConnected: true,
    _attrs: new Map(),
    getContext() { return null; },
  };
}

function makeHostCanvasStub(label = 'host') {
  return { __hostCanvas: label, __airHostCanvas: true, getContext() { return null; }, width: 64, height: 32 };
}

// Backend double that records every consultation. `mapping` is a Map from source
// object -> host canvas for getHostCanvas; `minted` is a Map for getOrCreateHostCanvas.
function makeRecordingBackend({ mapping = new Map(), minted = null, throwOnGet = false } = {}) {
  const calls = { getHostCanvas: [], getOrCreateHostCanvas: [] };
  return {
    calls,
    getHostCanvas(source) {
      calls.getHostCanvas.push(source);
      if (throwOnGet) throw new Error('backend disposed');
      return mapping.has(source) ? mapping.get(source) : null;
    },
    getOrCreateHostCanvas(source) {
      calls.getOrCreateHostCanvas.push(source);
      if (minted && minted.has(source)) return minted.get(source);
      if (mapping.has(source)) return mapping.get(source);
      return null;
    },
  };
}

function makeRecordingGl() {
  const calls = [];
  const gl = { __calls: calls, __thisSeen: [] };
  for (const method of GL_SOURCE_UPLOAD_METHODS) {
    gl[method] = function (...args) {
      calls.push({ method, args });
      gl.__thisSeen.push(this);
      return `${method}-result`;
    };
  }
  return gl;
}

test('M1180: glSourceArgIndex maps texSubImage2D 10-arg srcOffset form to -1 (no source position)', () => {
  assert.equal(glSourceArgIndex('texSubImage2D', 10), -1, '10-arg pixel-buffer form has pixels + srcOffset, not a source');
  assert.equal(glSourceArgIndex('texSubImage2D', 7), 6);
  assert.equal(glSourceArgIndex('texSubImage2D', 9), 8);
  assert.equal(glSourceArgIndex('texImage2D', 6), 5);
  assert.equal(glSourceArgIndex('texImage2D', 9), 8);
  assert.equal(glSourceArgIndex('texImage2D', 10), 8, 'texImage2D has no srcOffset overload; index 8 stays the candidate');
  assert.equal(glSourceArgIndex('texImage3D', 11), 9);
  assert.equal(glSourceArgIndex('texSubImage3D', 12), 10);
});

test('M1180: 7-arg texSubImage2D virtual canvas unwraps to host canvas, exact arg order/length and this', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const backend = makeRecordingBackend({ mapping: new Map([[virtualCanvas, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  const ctx = { label: 'the-gl-context' };
  const result = gl.texSubImage2D.call(ctx, 0x0de1, 0, 3, 5, 0x1908, 0x1401, virtualCanvas);
  assert.equal(result, 'texSubImage2D-result', 'wrapped call returns the original result');
  assert.equal(gl.__calls.length, 1);
  const seen = gl.__calls[0].args;
  assert.equal(seen.length, 7, 'argument count preserved');
  assert.deepEqual(seen.slice(0, 6), [0x0de1, 0, 3, 5, 0x1908, 0x1401], 'leading arguments forwarded verbatim');
  assert.equal(seen[6], hostCanvas, 'virtual source replaced by the native host canvas');
  assert.equal(gl.__thisSeen[0], ctx, 'original invoked with the caller this');
  assert.equal(installed.stats.unwrappedSources, 1);
  assert.equal(installed.stats.wrappedCalls, 1);
  assert.equal(backend.calls.getHostCanvas.length, 1);
  assert.equal(backend.calls.getHostCanvas[0], virtualCanvas);
  // Direct hit: the mint fallback must not be consulted.
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 0);
});

test('M1180: 9-arg Uint8Array pixels pass through untouched with ZERO backend consultations', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  // Even a backend that WOULD map the typed array (a hostile/buggy resolver) must
  // never be asked: pixel payloads are filtered before any backend call.
  const pixels = new Uint8Array(64 * 32 * 4);
  const backend = makeRecordingBackend({ mapping: new Map([[pixels, hostCanvas], [virtualCanvas, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  gl.texSubImage2D(0x0de1, 0, 0, 0, 64, 32, 0x1908, 0x1401, pixels);
  assert.equal(gl.__calls.length, 1);
  assert.equal(gl.__calls[0].args.length, 9);
  assert.equal(gl.__calls[0].args[8], pixels, 'typed-array pixels forwarded by identity');
  assert.equal(backend.calls.getHostCanvas.length, 0, 'getHostCanvas must not be called for pixel payloads');
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 0, 'getOrCreateHostCanvas must not be called for pixel payloads');
  assert.equal(installed.stats.unwrappedSources, 0);

  // DataView and other views take the same path.
  const view = new DataView(new ArrayBuffer(16));
  gl.texSubImage2D(0x0de1, 0, 0, 0, 2, 2, 0x1908, 0x1401, view);
  assert.equal(gl.__calls[1].args[8], view);
  assert.equal(backend.calls.getHostCanvas.length, 0, 'DataView pixels also skip the backend');

  // null pixels (texStorage-style forms) likewise never reach the backend.
  gl.texImage2D(0x0de1, 0, 0x1908, 2, 2, 0, 0x1908, 0x1401, null);
  assert.equal(gl.__calls[2].args[8], null);
  assert.equal(backend.calls.getHostCanvas.length, 0, 'null pixels also skip the backend');
});

test('M1180: 10-arg Uint8Array + srcOffset passes through untouched with ZERO backend consultations', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const pixels = new Uint8Array(64 * 32 * 4);
  const backend = makeRecordingBackend({ mapping: new Map([[pixels, hostCanvas], [virtualCanvas, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  gl.texSubImage2D(0x0de1, 0, 0, 0, 64, 32, 0x1908, 0x1401, pixels, 128);
  assert.equal(gl.__calls.length, 1);
  assert.equal(gl.__calls[0].args.length, 10, 'srcOffset argument preserved');
  assert.equal(gl.__calls[0].args[8], pixels, 'pixels forwarded by identity (never replaced by a host canvas)');
  assert.equal(gl.__calls[0].args[9], 128, 'srcOffset forwarded verbatim');
  assert.equal(backend.calls.getHostCanvas.length, 0);
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 0);
  assert.equal(installed.stats.unwrappedSources, 0);
});

test('M1180: 9-arg virtual canvas source (source overload) unwraps to host canvas', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const backend = makeRecordingBackend({ mapping: new Map([[virtualCanvas, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  gl.texSubImage2D(0x0de1, 0, 0, 0, 64, 32, 0x1908, 0x1401, virtualCanvas);
  assert.equal(gl.__calls[0].args.length, 9);
  assert.equal(gl.__calls[0].args[8], hostCanvas, '9-arg source overload unwrapped at index 8');
  assert.equal(installed.stats.unwrappedSources, 1);
  assert.equal(backend.calls.getHostCanvas.length, 1);
  assert.equal(backend.calls.getHostCanvas[0], virtualCanvas);

  // 9-arg texImage2D source overload takes the same path.
  gl.texImage2D(0x0de1, 0, 0x1908, 64, 32, 0, 0x1908, 0x1401, virtualCanvas);
  assert.equal(gl.__calls[1].args[8], hostCanvas);
  assert.equal(installed.stats.unwrappedSources, 2);
});

test('M1180: unminted virtual canvas (getHostCanvas null) resolves via getOrCreateHostCanvas fallback', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub('minted');
  // getHostCanvas knows the record but reports null (never minted); only the
  // guarded getOrCreateHostCanvas fallback can resolve this source.
  const backend = makeRecordingBackend({ minted: new Map([[virtualCanvas, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  gl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, virtualCanvas);
  assert.equal(gl.__calls[0].args[6], hostCanvas, 'unminted virtual canvas minted and unwrapped');
  assert.equal(backend.calls.getHostCanvas.length, 1, 'direct lookup attempted first');
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 1, 'mint fallback consulted exactly once');
  assert.equal(backend.calls.getOrCreateHostCanvas[0], virtualCanvas);
  assert.equal(installed.stats.unwrappedSources, 1);
});

test('M1180: mint fallback never fires for non-canvas virtual elements (img without getContext)', () => {
  const gl = makeRecordingGl();
  const imgLike = { tagName: 'IMG', localName: 'img', width: 8, height: 8, _attrs: new Map() };
  const hostCanvas = makeHostCanvasStub('wrong');
  const backend = makeRecordingBackend({ minted: new Map([[imgLike, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  gl.texImage2D(0x0de1, 0, 0x1908, 0x1908, 0x1401, imgLike);
  assert.equal(gl.__calls[0].args[5], imgLike, 'non-canvas virtual element forwarded unchanged (native overload decides)');
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 0, 'mint fallback gated on canvas-like shape');
  assert.equal(installed.stats.unwrappedSources, 0);
});

test('M1180: idempotent install called twice does not double-wrap or double-unwrap', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const backend = makeRecordingBackend({ mapping: new Map([[virtualCanvas, hostCanvas]]) });

  const first = installGlSourceUnwrap(gl, backend);
  assert.equal(first.installed, true);
  const wrappedTexSub = gl.texSubImage2D;
  const second = installGlSourceUnwrap(gl, backend);
  assert.equal(second, first, 'repeat install returns the same live result record');
  assert.equal(gl.texSubImage2D, wrappedTexSub, 'second install does not re-wrap the method');
  assert.equal(second.methods.length, 4, 'methods list is not duplicated by the second install');

  gl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, virtualCanvas);
  assert.equal(gl.__calls.length, 1, 'original invoked exactly once (no stacked wrappers)');
  assert.equal(gl.__calls[0].args[6], hostCanvas);
  assert.equal(first.stats.wrappedCalls, 1, 'single wrapper layer counts one wrapped call');
  assert.equal(first.stats.unwrappedSources, 1, 'source unwrapped exactly once');
  assert.equal(backend.calls.getHostCanvas.length, 1, 'backend consulted exactly once for the source');
});

test('M1180 ADR-037: throwing getHostCanvas fails closed with typed error and cause (never forwards unverified source)', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const backend = makeRecordingBackend({ throwOnGet: true });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  assert.throws(
    () => gl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, virtualCanvas),
    (err) => err
      && err.code === 'ERR_GL_SOURCE_BACKEND_FAILED'
      && err.cause
      && err.cause.message === 'backend disposed',
  );
  assert.equal(gl.__calls.length, 0, 'original upload is never invoked with an unverified source');
  assert.equal(installed.stats.unwrappedSources, 0);
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 0, 'no mint fallback consulted after backend failure');
});

test('M1180: wrapper-object source carrying .image virtual canvas unwraps through the inner element', () => {
  const gl = makeRecordingGl();
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const backend = makeRecordingBackend({ mapping: new Map([[virtualCanvas, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  // THREE-style wrapper: texture.image carries the virtual canvas; the wrapper
  // object itself has no backend record.
  const wrapper = { image: virtualCanvas, width: 64, height: 32 };
  gl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, wrapper);
  assert.equal(gl.__calls[0].args[6], hostCanvas, 'wrapper source replaced by the inner virtual canvas host backing');
  assert.equal(installed.stats.unwrappedSources, 1);
  assert.equal(backend.calls.getHostCanvas[0], wrapper, 'wrapper itself probed first (miss)');
  assert.ok(backend.calls.getHostCanvas.includes(virtualCanvas), 'inner virtual canvas probed via .image');
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 0, 'wrapper shape never triggers the mint fallback');

  // Sibling spellings: .source and .__raw carriers resolve the same way.
  const viaSource = { source: virtualCanvas };
  gl.texImage2D(0x0de1, 0, 0x1908, 0x1908, 0x1401, viaSource);
  assert.equal(gl.__calls[1].args[5], hostCanvas);

  const viaRaw = { __raw: virtualCanvas };
  gl.texSubImage2D(0x0de1, 0, 0, 0, 64, 32, 0x1908, 0x1401, viaRaw);
  assert.equal(gl.__calls[2].args[8], hostCanvas);
  assert.equal(installed.stats.unwrappedSources, 3);
});

test('M1180: resolveGlUploadSource never consults the backend for pixel payloads, null or primitives', () => {
  const virtualCanvas = makeVirtualCanvas();
  const hostCanvas = makeHostCanvasStub();
  const pixels = new Uint8Array(8);
  const backend = makeRecordingBackend({ mapping: new Map([[virtualCanvas, hostCanvas], [pixels, hostCanvas]]) });

  assert.equal(resolveGlUploadSource(pixels, backend), pixels, 'typed array returned by identity');
  assert.equal(resolveGlUploadSource(new DataView(new ArrayBuffer(4)), backend) instanceof DataView, true);
  assert.equal(resolveGlUploadSource(null, backend), null);
  assert.equal(resolveGlUploadSource(undefined, backend), undefined);
  assert.equal(resolveGlUploadSource(42, backend), 42);
  assert.equal(resolveGlUploadSource('canvas', backend), 'canvas');
  assert.equal(backend.calls.getHostCanvas.length, 0, 'backend untouched for non-source payloads');
  assert.equal(backend.calls.getOrCreateHostCanvas.length, 0);

  assert.equal(resolveGlUploadSource(virtualCanvas, backend), hostCanvas);
  assert.equal(backend.calls.getHostCanvas.length, 1);

  // Unminted fallback through the exported resolver as well.
  const mintedBackend = makeRecordingBackend({ minted: new Map([[virtualCanvas, hostCanvas]]) });
  assert.equal(resolveGlUploadSource(virtualCanvas, mintedBackend), hostCanvas);
  assert.equal(mintedBackend.calls.getOrCreateHostCanvas.length, 1);
});

test('M1180: already-native host canvas source passes through by identity (no self-replacement)', () => {
  const gl = makeRecordingGl();
  const hostCanvas = makeHostCanvasStub();
  // Backend that echoes the host canvas back (registered-canvas self-hit).
  const backend = makeRecordingBackend({ mapping: new Map([[hostCanvas, hostCanvas]]) });
  const installed = installGlSourceUnwrap(gl, backend);
  assert.equal(installed.installed, true);

  gl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, hostCanvas);
  assert.equal(gl.__calls[0].args[6], hostCanvas);
  assert.equal(installed.stats.unwrappedSources, 0, 'identity resolution is not counted as an unwrap');
});
