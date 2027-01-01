// M494: boot's wrapped beginFrame (beginFrameWithBootPipeline) must reuse the
// renderer's own _startFrame GL snapshot even when a stale non-null _savedState
// is left over from an earlier stand-alone frame. Reuse freshness is proven by
// reference identity: the finally block adopts renderer._savedState only when
// _startFrame replaced it during this beginFrame
// (renderer._savedState !== prevSavedState), and never re-captures the context
// through snapshotSharedExternalGl on the reuse path.
//
// Pure Node (mock env + stub renderer), no browser.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  readCoreWasm,
  createAirGameBoot,
} from './helpers.mjs';

const VP = { width: 640, height: 360, dpr: 1 };
const HTML = '<html><body><canvas id="stage" width="640" height="360"></canvas><script>setupgl</script></body></html>';

function makeSnapshot(seq) {
  return {
    valid: true,
    framebuffer: null,
    viewport: [0, 0, VP.width, VP.height],
    activeTexture: 0x84c0,
    textures: { 0: null, 1: null, 2: null },
    _seq: seq,
  };
}

function createSnapshotRenderer(control) {
  return {
    _inFrame: false,
    _savedState: null,
    _externalGlState: null,
    _snapshotCalls: 0,
    _snapshotCallsOutsideStartFrame: 0,
    _inStartFrame: false,
    capturedExternal: [],
    restoredExternal: 0,
    _startFrame() {
      this._inFrame = true;
      this._inStartFrame = true;
      try {
        this._savedState = this._snapshotContextState();
      } finally {
        this._inStartFrame = false;
      }
    },
    _snapshotContextState() {
      this._snapshotCalls += 1;
      if (!this._inStartFrame) this._snapshotCallsOutsideStartFrame += 1;
      const snap = control.nextSnapshot;
      control.nextSnapshot = null;
      return snap;
    },
    beginFrame() {
      if (control.callStartFrame) this._startFrame();
      return this;
    },
    drawPlan() { return { drawCalls: 1, instanceCount: 0 }; },
    endFrame() { this._inFrame = false; return this; },
    captureExternalGlState(snap) {
      this._externalGlState = snap;
      this.capturedExternal.push(snap);
      return true;
    },
    restoreExternalGlState() {
      this.restoredExternal += 1;
      return true;
    },
    dispose() {},
  };
}

function createAssemblyFactory(control) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : '');
    const renderer = control.renderer;
    const layoutEngine = {
      layoutTree() {
        const nodes = new Map();
        nodes.set(doc.documentElement, { x: 0, y: 0, w: VP.width, h: VP.height });
        nodes.set(doc.body, { x: 0, y: 0, w: VP.width, h: VP.height });
        return { nodes, source: 'stub', stats: {} };
      },
    };
    const handle = {
      version: 'stub-assembly/1',
      doc,
      root: doc.documentElement,
      renderer,
      layoutEngine,
      renderFrame(ts) {
        renderer.beginFrame({ timestamp: ts });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 0, drawCalls: 1 };
      },
      getStats() { return { renders: 1, stub: true }; },
      diagnostics() { return { engine: 'stub' }; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

async function createBootScenario() {
  const envBundle = createFakeEnv({ width: VP.width, height: VP.height, dpr: VP.dpr });
  const control = { renderer: null, nextSnapshot: null, callStartFrame: true };
  control.renderer = createSnapshotRenderer(control);
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__gameFrames = 0;
    },
  });
  const factory = createAssemblyFactory(control);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    host: undefined,
    viewport: { ...VP },
    options: {
      html: HTML,
      mode: 'webgl2',
      evaluator: evaluator.evaluate,
      coreWasm: readCoreWasm(),
      deps: { createAssembly: factory },
    },
  });
  await boot.init();
  const renderer = control.renderer;
  // Ignore any init-time hook activity so assertions cover only the explicit
  // wrapped beginFrame call below.
  renderer._snapshotCalls = 0;
  renderer._snapshotCallsOutsideStartFrame = 0;
  renderer.capturedExternal.length = 0;
  renderer.restoredExternal = 0;
  return { boot, renderer, control };
}

test('M494: stale non-null _savedState still reuses the fresh _startFrame snapshot (1 capture, external mirror adopted)', async () => {
  const { boot, renderer, control } = await createBootScenario();
  try {
    const oldSnap = makeSnapshot(1);
    const newSnap = makeSnapshot(2);
    renderer._savedState = oldSnap;
    renderer._externalGlState = null;
    control.callStartFrame = true;
    control.nextSnapshot = newSnap;

    const out = boot.runtimeHandle.renderer.beginFrame({ timestamp: 16 });
    assert.ok(out, 'wrapped beginFrame returned the renderer');

    // _startFrame captured exactly one fresh snapshot; boot did not sweep GL a
    // second time through snapshotSharedExternalGl.
    assert.equal(renderer._savedState, newSnap, 'renderer _savedState is the fresh snapshot');
    assert.equal(renderer._snapshotCalls, 1, 'exactly one context snapshot captured');
    assert.equal(renderer._snapshotCallsOutsideStartFrame, 0, 'boot never re-captured via snapshotSharedExternalGl');

    // The fresh snapshot was adopted as the shared external mirror.
    assert.equal(renderer.capturedExternal.length, 1, 'captureExternalGlState called once');
    assert.equal(renderer.capturedExternal[0], newSnap, 'captureExternalGlState received the fresh snapshot');
    assert.equal(renderer._externalGlState, newSnap, 'external mirror points at the fresh snapshot');
    assert.notEqual(renderer._externalGlState, oldSnap, 'stale snapshot was never adopted');
  } finally {
    boot.dispose();
  }
});

test('M494: when beginFrame does not replace _savedState, the stale snapshot is not adopted as externalGl', async () => {
  const { boot, renderer, control } = await createBootScenario();
  try {
    const oldSnap = makeSnapshot(3);
    renderer._savedState = oldSnap;
    renderer._externalGlState = null;
    control.callStartFrame = false;
    control.nextSnapshot = null;

    boot.runtimeHandle.renderer.beginFrame({ timestamp: 24 });

    assert.equal(renderer._savedState, oldSnap, 'stale _savedState left untouched');
    assert.equal(renderer._snapshotCalls, 0, 'no extra snapshot captured');
    assert.equal(renderer._snapshotCallsOutsideStartFrame, 0, 'snapshotSharedExternalGl not invoked');
    assert.equal(renderer.capturedExternal.length, 0, 'stale snapshot never passed to captureExternalGlState');
    assert.equal(renderer._externalGlState, null, 'external mirror stays unset');
  } finally {
    boot.dispose();
  }
});

test('M494: midFrameReback (_inFrame true) skips reuse and captures no snapshot', async () => {
  const { boot, renderer, control } = await createBootScenario();
  try {
    const oldSnap = makeSnapshot(4);
    renderer._inFrame = true;
    renderer._savedState = oldSnap;
    renderer._externalGlState = null;
    control.callStartFrame = false;
    control.nextSnapshot = null;

    boot.runtimeHandle.renderer.beginFrame({ timestamp: 32 });

    assert.equal(renderer._savedState, oldSnap, '_savedState untouched mid-frame');
    assert.equal(renderer._snapshotCalls, 0, 'no snapshot captured mid-frame');
    assert.equal(renderer._snapshotCallsOutsideStartFrame, 0, 'snapshotSharedExternalGl not invoked mid-frame');
    assert.equal(renderer.capturedExternal.length, 0, 'mid-frame beginFrame does not touch the external mirror');
    assert.equal(renderer._externalGlState, null, 'external mirror stays unset');
  } finally {
    boot.dispose();
  }
});
