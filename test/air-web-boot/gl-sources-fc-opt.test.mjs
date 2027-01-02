import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import * as current from '../../src/air-web-boot/gl-sources.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_REL = 'src/air-web-boot/gl-sources.mjs';

const baselineText = execFileSync('git', ['show', `${BASE_SHA}:${SRC_REL}`], {
  encoding: 'utf8',
  maxBuffer: 4 * 1024 * 1024,
});
const baselineUrl = `data:text/javascript;base64,${Buffer.from(baselineText.replace(/\r\n?/g, '\n'), 'utf8').toString('base64')}`;
const baseline = await import(baselineUrl);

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

test('ADR-037 GLSRCFC: baseline sha pins pre-cleanup source and public API signature is unchanged', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.ok(baselineText.includes('function safeBackendCall('), 'baseline contains the removed swallow helper');
  const currentText = readFileSync(new URL('../../src/air-web-boot/gl-sources.mjs', import.meta.url), 'utf8');
  assert.equal(currentText.includes('\r'), false, 'source uses pure LF');
  assert.equal(/catch\s*\{/.test(currentText), false, 'no bare optional catch binding swallows remain');
  assert.equal(currentText.includes('safeBackendCall'), false);
  assert.equal(currentText.includes('safeFieldRead'), false);

  assert.deepEqual(Object.keys(current).sort(), Object.keys(baseline).sort());
  assert.equal(current.glSourceArgIndex.length, baseline.glSourceArgIndex.length);
  assert.equal(current.resolveGlUploadSource.length, baseline.resolveGlUploadSource.length);
  assert.equal(current.installGlSourceUnwrap.length, baseline.installGlSourceUnwrap.length);
});

test('ADR-037 GLSRCFC: real mutation of backend getHostCanvas to throw fails closed with cause (baseline fail-open leg never runs)', () => {
  const rootCause = new Error('disposed backend mutation');
  const virtual = makeVirtualCanvas();
  const host = { tagName: 'CANVAS', __host: true };

  let baseMintCalls = 0;
  const baseGl = makeGl();
  const baseBackend = {
    getHostCanvas(src) {
      if (src === virtual) throw rootCause;
      return null;
    },
    getOrCreateHostCanvas() {
      baseMintCalls += 1;
      return host;
    },
  };
  baseline.installGlSourceUnwrap(baseGl, baseBackend);
  assert.equal(baseGl.texImage2D(0x0de1, 0, 0x1908, 0x1908, 0x1401, virtual), 'native-ok');
  assert.equal(baseMintCalls, 1, 'baseline swallowed getHostCanvas error and fell through to mint fallback');
  assert.equal(baseGl.calls[0].args[5], host, 'baseline uploaded fallback mint result despite backend error');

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
});
