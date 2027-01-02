import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import * as diagnosticsModule from '../../src/air-runtime/diagnostics.mjs';
import { createDiagnosticsCollector, sanitizeRenderedRuns } from '../../src/air-runtime/diagnostics.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const SRC_PATH = new URL('../../src/air-runtime/diagnostics.mjs', import.meta.url);

function isTypedDiagnosticsError(code) {
  return (err) => (
    err instanceof Error
    && err.name === 'DiagnosticsError'
    && err.code === code
    && err.cause !== undefined
    && err.cause !== null
  );
}

test('ADR-037 metadata, public API surface, arity and source hygiene are preserved', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  assert.deepEqual(Object.keys(diagnosticsModule).sort(), ['DIAGNOSTICS_EXPORTS', 'createDiagnosticsCollector', 'sanitizeRenderedRuns']);
  assert.equal(typeof diagnosticsModule.createDiagnosticsCollector, 'function');
  assert.equal(diagnosticsModule.createDiagnosticsCollector.length, 0);
  assert.equal(diagnosticsModule.sanitizeRenderedRuns.length, 1);
  assert.deepEqual(Object.keys(diagnosticsModule.DIAGNOSTICS_EXPORTS), ['createDiagnosticsCollector', 'sanitizeRenderedRuns']);
  assert.equal(diagnosticsModule.DIAGNOSTICS_EXPORTS.createDiagnosticsCollector, createDiagnosticsCollector);
  assert.equal(diagnosticsModule.DIAGNOSTICS_EXPORTS.sanitizeRenderedRuns, sanitizeRenderedRuns);

  const c = createDiagnosticsCollector();
  assert.deepEqual(Object.keys(c), [
    'recordMountTimings',
    'beginFrame',
    'endFrame',
    'abortFrame',
    'setCounts',
    'getCounts',
    'setReady',
    'recordError',
    'clearError',
    'snapshot',
    'frozenSnapshot',
    'publish',
    'getLastPublished',
  ]);
  const expectedArity = {
    recordMountTimings: 1,
    beginFrame: 0,
    endFrame: 0,
    abortFrame: 0,
    setCounts: 0,
    getCounts: 0,
    setReady: 1,
    recordError: 1,
    clearError: 0,
    snapshot: 0,
    frozenSnapshot: 0,
    publish: 0,
    getLastPublished: 0,
  };
  for (const key of Object.keys(c)) {
    assert.equal(typeof c[key], 'function');
    assert.equal(c[key].length, expectedArity[key], `${key} arity unchanged`);
  }

  const source = readFileSync(SRC_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must be pure LF');
  assert.equal(source.includes('node:'), false, 'source must not import node: builtins');
  assert.equal(/\bcatch\s*\{\s*(?:return\s+(?:null|undefined|0|false|\[\])|\/\/)/.test(source), false, 'no swallow catch blocks remain');
  assert.equal(source.includes('readNowSafe'), false);
});

test('non-exceptional contract semantics (null unmeasured ms, 0 count contract, invalid run filtering) are preserved', () => {
  let t = 100;
  const published = [];
  const c = createDiagnosticsCollector({ now: () => t, publish: (snap) => published.push(snap) });
  c.recordMountTimings({ mountMs: 3 });
  c.beginFrame();
  t = 50;
  c.endFrame({ frameMs: Number.NaN, buildMs: -1, instanceCount: -5, drawCalls: 1.5, textureUploads: '2', layoutMs: -2 });
  c.setCounts({ drawnBoxes: -1, nonBlankAlphaRatio: 2, renderedRuns: [{ kind: 'bad', rect: [0, 0, 1, 1], instanceIndex: 0 }] });
  const snap = c.publish();
  assert.equal(published.length, 1);
  assert.equal(published[0], snap);
  assert.equal(snap.lastFrame.frameMs, 0, 'non-monotonic clock delta still clamps to measured 0');
  assert.equal(snap.lastFrame.buildMs, null);
  assert.equal(snap.lastFrame.instanceCount, 0);
  assert.equal(snap.lastFrame.drawCalls, 0);
  assert.equal(snap.layoutCount, 0);
  assert.equal(snap.drawnBoxes, 0);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 1);
  assert.deepEqual(snap.renderedRuns, []);
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);

  const nanClock = createDiagnosticsCollector({ now: () => Number.NaN });
  nanClock.beginFrame();
  nanClock.endFrame({});
  assert.equal(nanClock.snapshot().lastFrame.frameMs, null, 'non-finite clock reading stays null contract');
});

test('real mutation negative: throwing host getters on counts, stats and timings propagate typed cause without fallback or partial commit', () => {
  const fallback = { calls: 0 };
  const fallbackChannel = () => { fallback.calls += 1; return 0; };
  const c = createDiagnosticsCollector();
  c.setCounts({ drawnBoxes: 7, drawnTextRuns: 3, drawnGlyphs: 5, drawCalls: 2, nonBlankAlphaRatio: 0.5, renderedRuns: [{ kind: 'box', rect: [0, 0, 2, 2], instanceIndex: 0 }] });
  c.recordMountTimings({ bootPrewarmMs: 8, mountMs: 4, firstFrameMs: 12 });
  c.endFrame({ frameMs: 9, instanceCount: 4, drawCalls: 2, textureUploads: 1 });
  const before = c.snapshot();

  for (const key of ['drawnBoxes', 'drawnTextRuns', 'drawnGlyphs', 'drawCalls', 'renderedRuns', 'nonBlankAlphaRatio']) {
    const cause = new Error(`host counts getter failed: ${key}`);
    const hostile = {
      [key]: 99,
      get [key === 'drawnBoxes' ? 'drawnTextRuns' : 'drawnBoxes']() {
        throw cause;
      },
    };
    assert.throws(
      () => {
        c.setCounts(hostile);
        fallbackChannel();
      },
      isTypedDiagnosticsError('DIAGNOSTICS_COUNTS_READ_FAILED'),
    );
  }
  assert.equal(fallback.calls, 0, 'fallback path must NEVER run when setCounts getter throws');
  assert.deepEqual(c.snapshot().nonBlankSample, before.nonBlankSample);
  assert.equal(c.snapshot().drawnBoxes, before.drawnBoxes);
  assert.deepEqual(c.snapshot().renderedRuns, before.renderedRuns);

  const statCause = new RangeError('kernel stats getter failed');
  for (const key of ['layoutMs', 'layoutRan', 'frameMs', 'buildMs', 'uploadMs', 'drawMs', 'instanceCount', 'drawCalls', 'textureUploads']) {
    const stats = {
      get [key]() {
        throw statCause;
      },
    };
    assert.throws(
      () => {
        c.endFrame(stats);
        fallbackChannel();
      },
      isTypedDiagnosticsError('DIAGNOSTICS_STATS_READ_FAILED'),
    );
  }
  assert.equal(fallback.calls, 0, 'fallback path must NEVER run when endFrame getter throws');
  assert.equal(c.snapshot().frameCount, before.frameCount, 'thrown endFrame never fabricates a counted frame');
  assert.deepEqual(c.snapshot().lastFrame, before.lastFrame);

  const timingCause = new TypeError('host timing getter failed');
  assert.throws(
    () => {
      c.recordMountTimings({ get mountMs() { throw timingCause; } });
      fallbackChannel();
    },
    isTypedDiagnosticsError('DIAGNOSTICS_TIMINGS_READ_FAILED'),
  );
  assert.equal(fallback.calls, 0);
  assert.deepEqual(c.snapshot().timing, before.timing);

  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const fn of [() => c.setCounts(proxy), () => c.endFrame(proxy), () => c.recordMountTimings(proxy)]) {
    assert.throws(fn, (err) => err instanceof Error && typeof err.code === 'string' && err.code.startsWith('DIAGNOSTICS_') && err.cause instanceof TypeError);
  }
});

test('real mutation negative: throwing clock and throwing publisher propagate typed errors with cause and zero fallback', () => {
  let fallbackCalls = 0;
  const fallbackClock = () => { fallbackCalls += 1; return 123; };
  const clockCause = new Error('host performance.now failed');
  let tick = 0;
  const clockFail = createDiagnosticsCollector({
    now: () => {
      tick += 1;
      if (tick === 1) return 100;
      throw clockCause;
    },
  });
  clockFail.beginFrame();
  assert.throws(
    () => {
      clockFail.endFrame({});
      fallbackClock();
    },
    isTypedDiagnosticsError('DIAGNOSTICS_CLOCK_FAILED'),
  );
  assert.equal(fallbackCalls, 0);
  assert.equal(clockFail.snapshot().lastFrame.frameMs, null);
  assert.equal(clockFail.snapshot().frameCount, 0);

  const beginCause = new Error('begin clock failed');
  const beginFail = createDiagnosticsCollector({
    now: () => {
      throw beginCause;
    },
  });
  assert.throws(() => beginFail.beginFrame(), isTypedDiagnosticsError('DIAGNOSTICS_CLOCK_FAILED'));
  assert.equal(beginFail.snapshot().frameInFlight, false);

  const pubCause = new Error('audit sink offline');
  const received = [];
  const pubFail = createDiagnosticsCollector({
    publish: (snap) => {
      received.push(snap);
      throw pubCause;
    },
  });
  assert.throws(
    () => {
      pubFail.publish();
      fallbackCalls += 1;
    },
    (err) => {
      assert.equal(isTypedDiagnosticsError('DIAGNOSTICS_PUBLISH_FAILED')(err), true);
      assert.equal(err.cause, pubCause);
      return true;
    },
  );
  assert.equal(fallbackCalls, 0, 'publish failure must never trigger fallback channel');
  assert.equal(received.length, 1);
  assert.equal(pubFail.getLastPublished().engine, 'air-native');
  assert.equal(validateDiagnosticsSnapshot(pubFail.snapshot()).ok, true);
});
