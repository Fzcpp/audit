// M609: boxhead (webgl2-3d) screenshot zero-byte gap.
//
// M596 real-parity evidence: boxhead booted and rendered 16-22 frames in
// webgl2-3d mode with zero errors, yet Page.captureScreenshot returned no
// bytes on both attempts (presentedFrames=0 uploadedFrames=0 in diagnostics),
// while brick-breaker (canvas2d) captured a 228,701-byte screenshot. The
// wt-596 runner predates the M566 hardening (single CDP attempt, no
// preserveDrawingBuffer request, no toDataURL fallback), so the kept-alive
// drawing buffer + readback path never engaged; the boot-owned WebGL2 default
// also omitted preserveDrawingBuffer, and the presented-frame counters only
// counted the canvas2d presenter, which made webgl2-3d diagnostics misleading.
//
// These pure-Node tests pin the localized boot-side fix: a boot-owned host is
// created with preserveDrawingBuffer:true by default (explicit caller attrs
// still win), every rendered webgl2-3d frame flushes the shared context once
// and counts into sharedGlFrames/sharedGlPresentedFrames, canvas2d presenter
// accounting is unchanged, and a throwing flush is recorded without failing
// the frame.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';

function glEvaluator() {
  return createRecordingEvaluator({
    run(record) {
      record.win.__gl = record.win.document.getElementById('gl').getContext('webgl2');
    },
  });
}

function countingFlush(gl) {
  const record = { calls: 0 };
  gl.flush = () => {
    record.calls += 1;
  };
  return record;
}

function ownedHostBoot(envBundle, extraOptions = {}) {
  const captured = [];
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      evaluator: glEvaluator().evaluate,
      mode: 'webgl2',
      ...extraOptions,
      deps: {
        createAssembly: createStubAssemblyFactory({}),
        createBrowserHost: (hostEnv, hostOptions) => {
          captured.push({ env: hostEnv, options: hostOptions });
          return createFakeHost({ gl: envBundle.gl }).host;
        },
      },
    },
  });
  return { boot, captured };
}

test('owned host defaults to preserveDrawingBuffer:true so async readback keeps the last frame', async () => {
  const envBundle = createFakeEnv();
  const { boot, captured } = ownedHostBoot(envBundle);
  try {
    await boot.init();
    assert.equal(captured.length >= 1, true, 'boot created its owned host through the factory seam');
    const attrs = captured[0].options && captured[0].options.contextAttributes;
    assert.ok(attrs && typeof attrs === 'object', 'owned host received context attributes');
    assert.equal(attrs.preserveDrawingBuffer, true);
    assert.equal(attrs.depth, true, 'existing 3D defaults are kept');
    assert.equal(attrs.antialias, true, 'existing 3D defaults are kept');
    assert.equal(boot.getDiagnostics().ownsHost, true);
  } finally {
    boot.dispose();
  }
});

test('explicit caller contextAttributes still win over the preserved-buffer default', async () => {
  const envBundle = createFakeEnv();
  const { boot, captured } = ownedHostBoot(envBundle, {
    contextAttributes: { preserveDrawingBuffer: false, depth: false },
  });
  try {
    await boot.init();
    const attrs = captured[0].options && captured[0].options.contextAttributes;
    assert.equal(attrs.preserveDrawingBuffer, false, 'explicit false is honored (escape hatch)');
    assert.equal(attrs.depth, false);
  } finally {
    boot.dispose();
  }
});

test('rendered webgl2-3d frames flush the shared context once and count as shared-GL presents', async () => {
  const envBundle = createFakeEnv();
  const flush = countingFlush(envBundle.gl);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      evaluator: glEvaluator().evaluate,
      mode: 'webgl2',
      deps: { createAssembly: createStubAssemblyFactory({}) },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.getSharedWebGLContext(), envBundle.gl);
    assert.equal(boot.render(10).rendered, true);
    assert.equal(boot.render(26).rendered, true);
    assert.equal(flush.calls, 2, 'one flush per rendered shared-context frame');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.renderedFrames, 2);
    assert.equal(frames.sharedGlFrames, 2);
    assert.equal(frames.sharedGlPresentedFrames, 2);
    assert.equal(frames.presentedFrames, 0, 'canvas2d presenter counters stay zero in webgl2-3d by construction');
    assert.equal(frames.uploadedFrames, 0);
  } finally {
    boot.dispose();
  }
});

test('a throwing shared-GL flush is recorded and does not fail the frame', async () => {
  const gl = createMockGL2({});
  gl.flush = () => {
    throw new Error('flush-boom');
  };
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      evaluator: glEvaluator().evaluate,
      mode: 'webgl2',
      deps: { createAssembly: createStubAssemblyFactory({}) },
    },
  });
  try {
    await boot.init();
    const result = boot.render(10);
    assert.equal(result.rendered, true, 'flush failure never fails a rendered frame');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.sharedGlFrames, 1, 'the frame still counts as presented on the shared context');
    const flushErrors = boot.errors.filter((entry) => entry.phase === 'gl-flush');
    assert.equal(flushErrors.length, 1);
    assert.match(flushErrors[0].message, /flush-boom/);
  } finally {
    boot.dispose();
  }
});

test('2D canvas frames also present on the shared GL and flush once per rendered frame', async () => {
  const envBundle = createFakeEnv();
  const flush = countingFlush(envBundle.gl);
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__ctx = record.win.document.getElementById('gl').getContext('2d');
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory({}) },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.render(10).rendered, true);
    assert.equal(flush.calls, 1, 'the unified shared-GL path flushes once per rendered frame');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.sharedGlFrames, 1);
    assert.equal(frames.sharedGlPresentedFrames, 1);
    assert.equal(frames.uploadedFrames, 1);
  } finally {
    boot.dispose();
  }
});
