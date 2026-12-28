import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { installGlSourceUnwrap } from '../../src/air-web-boot/gl-sources.mjs';
import { createFakeHostCanvasFactory, createVirtualCanvasElement } from './helpers.mjs';

// M1192: every WebGL2 context the canvas backend vends to game code must
// carry the tex* source unwrap (virtual canvas -> host backing canvas).
// The backend receives the installer by dependency injection
// (options.installGlSourceUnwrap) so air-canvas-host never imports
// air-web-boot/gl-sources.mjs (layering). These fakes model native GL:
// upload methods record the exact source argument they received.

function makeFakeGl(canvas, label) {
  const calls = [];
  const gl = {
    label,
    canvas,
    calls,
    _lost: false,
    isContextLost() { return gl._lost; },
    getExtension(name) {
      if (name !== 'WEBGL_lose_context') return null;
      return {
        loseContext() { gl._lost = true; },
        restoreContext() { gl._lost = false; },
      };
    },
    texImage2D(...args) { calls.push(['texImage2D', args]); return 'img2d'; },
    texSubImage2D(...args) { calls.push(['texSubImage2D', args]); return 'sub2d'; },
    texImage3D(...args) { calls.push(['texImage3D', args]); return 'img3d'; },
    texSubImage3D(...args) { calls.push(['texSubImage3D', args]); return 'sub3d'; },
  };
  return gl;
}

function makeNativeCanvas(label) {
  const canvas = {
    label,
    width: 300,
    height: 150,
    _gl: null,
    getContext(kind) {
      if (kind !== 'webgl2') return null;
      if (!this._gl) this._gl = makeFakeGl(this, label);
      return this._gl;
    },
  };
  return canvas;
}

function connected(el) {
  Object.defineProperty(el, 'isConnected', { value: true, configurable: true });
  return el;
}

function detached(el) {
  Object.defineProperty(el, 'isConnected', { value: false, configurable: true });
  return el;
}

function assertUploadsUnwrapped(gl, virtual, host) {
  const imgCall = gl.calls.find((c) => c[0] === 'texImage2D');
  assert.ok(imgCall, 'texImage2D recorded');
  assert.equal(imgCall[1][5], host, '6-arg texImage2D source unwrapped to host canvas');
  const subCalls = gl.calls.filter((c) => c[0] === 'texSubImage2D');
  assert.ok(subCalls.length >= 2, 'texSubImage2D calls recorded');
  assert.equal(subCalls[0][1][6], host, '7-arg texSubImage2D source unwrapped to host canvas');
  assert.equal(subCalls[1][1][8], host, '9-arg texSubImage2D source unwrapped to host canvas');
  const pixels = new Uint8Array(16);
  gl.texSubImage2D(0x0de1, 0, 0, 0, 2, 2, 0x1908, 0x1401, pixels);
  const last = gl.calls[gl.calls.length - 1];
  assert.equal(last[1][8], pixels, 'typed-array pixels never unwrapped');
  assert.notEqual(last[1][8], virtual);
}

function exerciseUploads(gl, virtual) {
  gl.texImage2D(0x0de1, 0, 0x1908, 0x1908, 0x1401, virtual);
  gl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, virtual);
  gl.texSubImage2D(0x0de1, 0, 0, 0, 64, 32, 0x1908, 0x1401, virtual);
}

test('M1192 isolated provider context gets tex source unwrapping', () => {
  const screenCanvas = makeNativeCanvas('screen-native');
  const screenGl = screenCanvas.getContext('webgl2');
  const isolatedGlById = new Map();
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: (element) => {
      if (!isolatedGlById.has(element.id)) {
        isolatedGlById.set(element.id, makeNativeCanvas(`iso:${element.id}`).getContext('webgl2'));
      }
      return isolatedGlById.get(element.id);
    },
    installGlSourceUnwrap,
  });

  const stage = connected(createVirtualCanvasElement({ id: 'stage', width: 800, height: 600 }));
  const probe = detached(createVirtualCanvasElement({ id: 'probe', width: 64, height: 32 }));

  const stageGl = backend.getContext(stage, 'webgl2');
  assert.equal(stageGl, screenGl, 'primary still binds shared GL');

  const probeGl = backend.getContext(probe, 'webgl2');
  assert.ok(probeGl, 'probe receives isolated context');
  assert.notEqual(probeGl, screenGl);

  // Virtual source canvas with a 2d host backing minted by this backend.
  const srcVirtual = createVirtualCanvasElement({ id: 'src', width: 64, height: 32 });
  backend.getContext(srcVirtual, '2d');
  const host = backend.getHostCanvas(srcVirtual);
  assert.ok(host, 'source virtual canvas has a host backing');
  assert.notEqual(host, srcVirtual);

  exerciseUploads(probeGl, srcVirtual);
  assertUploadsUnwrapped(probeGl, srcVirtual, host);

  const stats = backend.getStats();
  assert.equal(stats.glSourceUnwrapInstallAttempts >= 2, true, 'installer ran for shared + isolated');
  assert.equal(stats.glSourceUnwrapInstallErrors, 0);
  assert.equal(stats.glSourceUnwrapInstalledContexts >= 2, true);
});

test('M1192 probe early-return context (host-backing fallback) is wrapped', () => {
  const screenCanvas = makeNativeCanvas('screen-native-2');
  const screenGl = screenCanvas.getContext('webgl2');
  const backend = createCanvasBackend({
    createHostCanvas: (w, h, el) => {
      const canvas = {
        width: w,
        height: h,
        _gl: null,
        getContext(kind) {
          if (kind !== 'webgl2') return null;
          if (!this._gl) this._gl = makeFakeGl(this, `backing:${el && el.id}`);
          return this._gl;
        },
      };
      return canvas;
    },
    getWebGL2: () => screenGl,
    installGlSourceUnwrap,
  });

  const stage = connected(createVirtualCanvasElement({ id: 'pstage', width: 800, height: 600 }));
  backend.getContext(stage, 'webgl2');

  // Detached element, no isolated provider injected: getContextWebGL2 takes
  // the probe early-return path (acquireIsolatedWebGL2 on the host backing)
  // and RETURNS that probe context to the game caller.
  const probe = detached(createVirtualCanvasElement({ id: 'pprobe', width: 64, height: 32 }));
  const probeGl = backend.getContext(probe, 'webgl2');
  assert.ok(probeGl, 'probe early-return context is game-facing');
  assert.notEqual(probeGl, screenGl);
  assert.equal(backend.getStats().webgl2IsolatedContexts >= 1, true);

  const stats = backend.getStats();
  assert.equal(stats.glSourceUnwrapInstallAttempts >= 2, true, 'probe context wrapped on early return');
  const probeHost = backend.getHostCanvas(probe);
  assert.ok(probeHost, 'probe element has host backing (its GL canvas)');
  probeGl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, probe);
  const last = probeGl.calls[probeGl.calls.length - 1];
  assert.equal(last[1][6], probeHost, 'virtual probe canvas source unwrapped to its host');
});

test('M1192 without installer option backend vends contexts unwrapped (backward compatible)', () => {
  const screenCanvas = makeNativeCanvas('screen-native-3');
  const screenGl = screenCanvas.getContext('webgl2');
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: (element) => makeNativeCanvas(`iso:${element.id}`).getContext('webgl2'),
  });

  const probe = detached(createVirtualCanvasElement({ id: 'noinst', width: 64, height: 32 }));
  const gl = backend.getContext(probe, 'webgl2');
  assert.ok(gl, 'context still vended without installer');
  const srcVirtual = createVirtualCanvasElement({ id: 'noinst-src', width: 64, height: 32 });
  backend.getContext(srcVirtual, '2d');
  const host = backend.getHostCanvas(srcVirtual);
  assert.ok(host);
  gl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, srcVirtual);
  const last = gl.calls[gl.calls.length - 1];
  assert.equal(last[1][6], srcVirtual, 'no installer: source passes through verbatim');
  const stats = backend.getStats();
  assert.equal(stats.glSourceUnwrapInstallAttempts, 0);
  assert.equal(stats.glSourceUnwrapInstalledContexts, 0);
  assert.equal(stats.glSourceUnwrapInstallErrors, 0);
});

test('M1192 throwing installer is fail-soft and counted', () => {
  const screenCanvas = makeNativeCanvas('screen-native-4');
  const screenGl = screenCanvas.getContext('webgl2');
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: (element) => makeNativeCanvas(`iso:${element.id}`).getContext('webgl2'),
    installGlSourceUnwrap: () => { throw new Error('installer boom'); },
  });
  const probe = detached(createVirtualCanvasElement({ id: 'throwinst', width: 64, height: 32 }));
  const gl = backend.getContext(probe, 'webgl2');
  assert.ok(gl, 'context acquisition survives a throwing installer');
  const stats = backend.getStats();
  assert.equal(stats.glSourceUnwrapInstallAttempts, 1);
  assert.equal(stats.glSourceUnwrapInstallErrors, 1);
  assert.equal(stats.glSourceUnwrapInstalledContexts, 0);
});

test('M1192 installer receives backend api exposing getHostCanvas and getOrCreateHostCanvas', () => {
  const seen = [];
  const screenCanvas = makeNativeCanvas('screen-native-5');
  const screenGl = screenCanvas.getContext('webgl2');
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: (element) => makeNativeCanvas(`iso:${element.id}`).getContext('webgl2'),
    installGlSourceUnwrap: (gl, api) => {
      seen.push({ gl, api });
      return installGlSourceUnwrap(gl, api);
    },
  });
  const probe = detached(createVirtualCanvasElement({ id: 'apiProbe', width: 64, height: 32 }));
  const gl = backend.getContext(probe, 'webgl2');
  assert.ok(gl);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].gl, gl);
  assert.equal(seen[0].api, backend, 'installer receives the backend public api object');
  assert.equal(typeof seen[0].api.getHostCanvas, 'function');
  assert.equal(typeof seen[0].api.getOrCreateHostCanvas, 'function');
});

test('M1192 canvas-backend source has no air-web-boot import (layering)', () => {
  const srcUrl = new URL('../../src/air-canvas-host/canvas-backend.mjs', import.meta.url);
  const text = readFileSync(srcUrl, 'utf8').replace(/\r\n?/g, '\n');
  const codeOnly = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const imports = [...codeOnly.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(imports.length >= 1, 'backend still imports its own layer modules');
  for (const spec of imports) {
    assert.equal(spec.startsWith('air-web-boot'), false, `backend must not import air-web-boot, got ${spec}`);
    assert.equal(spec.includes('air-web-boot'), false, `backend must not import air-web-boot, got ${spec}`);
    assert.equal(spec.includes('gl-sources'), false, `backend must not import gl-sources, got ${spec}`);
  }
});
