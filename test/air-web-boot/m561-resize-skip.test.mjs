import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';

// M561 regression: ResizeObserver reports the observed screen canvas once on subscribe and
// again after applyScreenCanvasSizing touches its style. The boot host-resize callback used to
// rerun a full synchronous layout pass (refreshLayoutForResize) and dispatch another virtual
// window resize for that unchanged viewport, feeding ResizeObserver loops and stalling the
// browser main thread long enough for the CDP sample poll to time out.

function makeResizeBoot() {
  const resized = [];
  const html = '<html><body><div id="content"></div><script>watch</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('resize', () => {
        resized.push([record.win.innerWidth, record.win.innerHeight, record.win.devicePixelRatio]);
      });
    },
  });
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl, width: 800, height: 600, dpr: 1 });
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    viewport: { width: 800, height: 600, dpr: 1 },
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: stubAssembly },
    },
  });
  return { boot, resized, hostBundle, stubAssembly };
}

test('host resize with unchanged viewport is skipped: no resize dispatch, no layout, no frame', async () => {
  const { boot, resized, hostBundle, stubAssembly } = makeResizeBoot();
  try {
    await boot.init();
    const record = stubAssembly.instances[0].record;
    const layoutCallsAfterInit = record.layoutTreeCalls;
    const renderCallsAfterInit = record.renderFrameCalls.length;

    // ResizeObserver initial notification / style-feedback callback reports the same 800x600@1.
    hostBundle.emitResize({ width: 800, height: 600, dpr: 1 });
    hostBundle.emitResize({ width: 800, height: 600, dpr: 1 });

    assert.deepEqual(resized, [], 'unchanged viewport must not dispatch a virtual window resize');
    assert.deepEqual(boot.viewport, { width: 800, height: 600, dpr: 1 });
    assert.equal(record.layoutTreeCalls, layoutCallsAfterInit, 'unchanged viewport must not rerun layout');
    assert.equal(record.renderFrameCalls.length, renderCallsAfterInit, 'unchanged viewport must not rerun a frame');
  } finally {
    boot.dispose();
  }
});

test('readLiveViewport divergence does not drop a real host resize to the host size', async () => {
  const resized = [];
  const html = '<html><body><div id="content"></div><script>watch</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('resize', () => {
        resized.push([record.win.innerWidth, record.win.innerHeight, record.win.devicePixelRatio]);
      });
    },
  });
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl, width: 1000, height: 900, dpr: 1 });
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    viewport: { width: 800, height: 600, dpr: 1 },
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    const record = stubAssembly.instances[0].record;
    const layoutCallsAfterInit = record.layoutTreeCalls;

    // Explicit boot viewport (800x600) differs from host.getViewport() (1000x900).
    // readLiveViewport() paths sync the closure viewport to the host size without applying it:
    // boot.viewport, virtual window innerWidth and the screen canvas stay at 800x600.
    boot.inputBridge.getState();
    assert.deepEqual(boot.getViewport(), { width: 1000, height: 900, dpr: 1 });
    assert.deepEqual(boot.viewport, { width: 800, height: 600, dpr: 1 });
    assert.equal(boot.window.innerWidth, 800);
    assert.equal(boot.screenCanvas.style.width, '800px');

    // A real host resize to the host size must still be applied, not skipped as "unchanged".
    hostBundle.emitResize({ width: 1000, height: 900, dpr: 1 });
    assert.deepEqual(resized, [[1000, 900, 1]]);
    assert.deepEqual(boot.viewport, { width: 1000, height: 900, dpr: 1 });
    assert.equal(boot.window.innerWidth, 1000);
    assert.equal(boot.window.innerHeight, 900);
    assert.equal(boot.screenCanvas.style.width, '1000px');
    assert.equal(boot.screenCanvas.style.height, '900px');
    assert.equal(record.layoutTreeCalls, layoutCallsAfterInit + 1, 'changed applied viewport refreshes layout once');

    // The ResizeObserver echo of the now-applied viewport is skipped again.
    hostBundle.emitResize({ width: 1000, height: 900, dpr: 1 });
    assert.deepEqual(resized, [[1000, 900, 1]]);
    assert.equal(record.layoutTreeCalls, layoutCallsAfterInit + 1);
  } finally {
    boot.dispose();
  }
});

test('host resize with changed dimensions or dpr still updates viewport, dispatches resize and lays out once', async () => {
  const { boot, resized, hostBundle, stubAssembly } = makeResizeBoot();
  try {
    await boot.init();
    const record = stubAssembly.instances[0].record;
    const layoutCallsAfterInit = record.layoutTreeCalls;

    hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
    assert.deepEqual(resized, [[500, 300, 1]]);
    assert.deepEqual(boot.viewport, { width: 500, height: 300, dpr: 1 });
    assert.equal(record.layoutTreeCalls, layoutCallsAfterInit + 1, 'changed viewport refreshes layout once');

    // The observer echoes the now-current viewport: skipped again.
    hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
    assert.deepEqual(resized, [[500, 300, 1]]);
    assert.equal(record.layoutTreeCalls, layoutCallsAfterInit + 1);

    hostBundle.emitResize({ width: 500, height: 300, dpr: 2 });
    assert.deepEqual(resized, [[500, 300, 1], [500, 300, 2]]);
    assert.deepEqual(boot.viewport, { width: 500, height: 300, dpr: 2 });
    assert.equal(record.layoutTreeCalls, layoutCallsAfterInit + 2);
  } finally {
    boot.dispose();
  }
});
