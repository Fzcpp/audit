import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { installGlSourceUnwrap } from '../../src/air-web-boot/gl-sources.mjs';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';

// M1192: boot injects installGlSourceUnwrap into the canvas backend it
// creates, so EVERY WebGL2 context vended through the backend (shared
// passthrough, isolated provider, canvas2d-mode direct getContext) carries
// tex* source unwrapping — not only the boot shared context installed in
// getSharedGL. Boxhead regression shape: diagnostics.mode resolves to
// canvas2d, yet game code still requests webgl2 on a detached canvas and
// uploads a virtual canvas source.

function makeUploadGl(label) {
  const calls = [];
  const gl = {
    label,
    canvas: null,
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
    texImage2D(...args) { calls.push(['texImage2D', args]); return true; },
    texSubImage2D(...args) { calls.push(['texSubImage2D', args]); return true; },
    texImage3D(...args) { calls.push(['texImage3D', args]); return true; },
    texSubImage3D(...args) { calls.push(['texSubImage3D', args]); return true; },
  };
  return gl;
}

test('M1192 boot-created backend receives installer and unwraps every shared-context upload', async () => {
  const sharedGl = makeUploadGl('shared');
  const envBundle = createFakeEnv({ gl: sharedGl });
  const isolatedGl = makeUploadGl('isolated');
  const html = '<html><body><canvas id="game" width="320" height="180"></canvas><script>setup2d</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      // canvas2d-mode shape: main canvas takes a 2d context first.
      record.win.__ctx = doc.getElementById('game').getContext('2d');
      // Detached throwaway canvas (game probe): must get isolated GL.
      const probe = doc.createElement('canvas');
      probe.width = 64;
      probe.height = 32;
      record.win.__probe = probe;
      record.win.__probeGl = probe.getContext('webgl2');
      // Virtual source canvas with a 2d host backing.
      const src = doc.createElement('canvas');
      src.width = 64;
      src.height = 32;
      src.getContext('2d');
      record.win.__src = src;
    },
  });
  const stubAssembly = createStubAssemblyFactory();
  const presenterStub = createStubPresenterFactory();
  let capturedBackendOptions = null;
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      mode: 'webgl2',
      evaluator: evaluator.evaluate,
      deps: {
        createAssembly: stubAssembly,
        createPresenter: presenterStub,
        createCanvasBackend: (opts) => {
          capturedBackendOptions = opts;
          return createCanvasBackend({
            ...opts,
            getIsolatedWebGL2: () => isolatedGl,
          });
        },
      },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2', 'boxhead-shaped canvas2d resolution');
    assert.ok(capturedBackendOptions, 'boot created the backend');
    assert.equal(
      capturedBackendOptions.installGlSourceUnwrap,
      installGlSourceUnwrap,
      'boot injects the real installer into backendOptions',
    );

    const probeGl = boot.window.__probeGl;
    assert.equal(probeGl, sharedGl, 'detached canvas binds the single shared context (no second context minted)');
    assert.equal(isolatedGl.calls.length, 0, 'isolated provider never creates a second WebGL2 context');
    const src = boot.window.__src;
    const host = boot.canvasBackend.getHostCanvas(src);
    assert.ok(host, 'virtual source has host backing');
    assert.notEqual(host, src);

    probeGl.texImage2D(0x0de1, 0, 0x1908, 0x1908, 0x1401, src);
    probeGl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, src);
    probeGl.texSubImage2D(0x0de1, 0, 0, 0, 64, 32, 0x1908, 0x1401, src);
    const pixels = new Uint8Array(16);
    probeGl.texSubImage2D(0x0de1, 0, 0, 0, 2, 2, 0x1908, 0x1401, pixels);

    const img = sharedGl.calls.find((c) => c[0] === 'texImage2D');
    assert.equal(img[1][5], host, '6-arg texImage2D unwrapped on shared context');
    const subs = sharedGl.calls.filter((c) => c[0] === 'texSubImage2D');
    assert.equal(subs[0][1][6], host, '7-arg texSubImage2D unwrapped on isolated context');
    assert.equal(subs[1][1][8], host, '9-arg texSubImage2D unwrapped on isolated context');
    assert.equal(subs[2][1][8], pixels, 'typed-array pixels never unwrapped');

    const stats = boot.canvasBackend.getStats();
    assert.equal('webgl2IsolatedContexts' in stats, false, 'isolated context counter retired');
    assert.ok(stats.webgl2Passthroughs >= 1, 'shared context routed through the unified binding');
    assert.equal(stats.glSourceUnwrapInstalledContexts >= 1, true);
    assert.equal(stats.glSourceUnwrapInstallErrors, 0);
  } finally {
    boot.dispose();
  }
});

test('M1192 boot shared context still unwraps (getSharedGL path unchanged)', async () => {
  const sharedGl = makeUploadGl('shared-2');
  // MockGL2-style surface boot/presenter may touch is avoided by stub assembly;
  // shared GL here only needs upload methods + canvas for the backend.
  sharedGl.TEXTURE_2D = 0x0de1;
  sharedGl.RGBA = 0x1908;
  sharedGl.UNSIGNED_BYTE = 0x1401;
  const envBundle = createFakeEnv({ gl: sharedGl });
  const html = '<html><body><canvas id="gl" width="300" height="150"></canvas><script>setupgl</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      record.win.__gl = doc.getElementById('gl').getContext('webgl2');
      const src = doc.createElement('canvas');
      src.width = 64;
      src.height = 32;
      src.getContext('2d');
      record.win.__src = src;
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.window.__gl, sharedGl, 'shared context identity preserved');
    assert.equal(boot.getSharedWebGLContext(), sharedGl);
    assert.equal(boot.glSourceUnwrap.installed, true, 'shared-path unwrap still installed');
    const src = boot.window.__src;
    const host = boot.canvasBackend.getHostCanvas(src);
    assert.ok(host);
    sharedGl.texSubImage2D(0x0de1, 0, 0, 0, 0x1908, 0x1401, src);
    const last = sharedGl.calls[sharedGl.calls.length - 1];
    assert.equal(last[1][6], host, 'shared context unwraps virtual source');
  } finally {
    boot.dispose();
  }
});
