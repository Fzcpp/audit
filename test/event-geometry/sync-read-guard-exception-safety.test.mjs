import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createSyncReadGuard } from '../../src/event-geometry/sync-read-guard.mjs';

// M1082 exception-safety regression suite for the sync layout read guard.
// The guard module itself holds no module-level layout lock: the only
// "locked" state during a read is scheduler.flushing, whose flush() finally
// already releases it. These tests pin the guard-level invariants that must
// survive a throw from any callback the guard drives (scheduler flush,
// native readers, metrics hooks) or from a nested read during an active
// flush, so later layout passes never stay blocked or silently skipped.

function makeSession(state, onDelta) {
  const calls = { delta: 0, full: 0 };
  return {
    calls,
    sendDelta(ops) {
      calls.delta += 1;
      if (ops.length > 0 && ops[ops.length - 1].styleId !== undefined) state.width = ops[ops.length - 1].styleId;
      if (onDelta) onDelta(ops);
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
    sendFull() {
      calls.full += 1;
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
  };
}

function makeScheduler(state, onDelta) {
  const session = makeSession(state, onDelta);
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'inst-1', relativeRects: [0, 0, 100, 40] });
  return { scheduler, session };
}

// Targets used with guard.install carry NO own offsetWidth, so the guarded
// getter falls through to the scheduler record (100). Targets that do carry
// an own numeric offsetWidth keep it via readNativeOriginal, which is the
// correct passthrough -- install/uninstall fidelity is asserted on those.
function makeInstallTarget() {
  return { instanceId: 'inst-1' };
}

function writeLayout(scheduler, styleId) {
  scheduler.markStyleChange('inst-1', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId }] });
}

test('M1082 single guarded read enters and exits cleanly: depth returns to 0, clean hit counted, no flush', () => {
  let observedDepth = null;
  let guardRef = null;
  const state = { width: 100 };
  const { scheduler } = makeScheduler(state);
  // readNativeOffset runs INSIDE every guarded read: depth must read 1
  // there (proving the public entry -- direct method AND installed
  // getter -- is depth-tracked via runGuardedRead), and 0 at rest.
  const guard = createSyncReadGuard({
    scheduler,
    readNativeOffset() {
      observedDepth = guardRef.readDepth;
      return undefined; // fall through to the scheduler record (100)
    },
  });
  guardRef = guard;

  assert.equal(guard.readDepth, 0, 'fresh guard starts unlocked at depth 0');
  assert.equal(guard.offsetWidth('inst-1'), 100);
  assert.equal(observedDepth, 1, 'direct method read holds depth 1 while inside the callback');
  assert.equal(guard.readDepth, 0, 'direct method path balanced after exit (try/finally decrement)');
  // Installed getter and Proxy paths go through readGuarded -> runGuardedRead too.
  const el = makeInstallTarget();
  guard.install(el);
  assert.equal(el.offsetWidth, 100);
  assert.equal(observedDepth, 1, 'installed getter holds depth 1 while inside the callback');
  assert.equal(guard.readDepth, 0, 'installed getter balanced after clean read');
  const proxied = guard.wrap(el);
  assert.equal(proxied.offsetWidth, 100);
  assert.equal(observedDepth, 1, 'Proxy path holds depth 1 while inside the callback');
  assert.equal(guard.readDepth, 0, 'Proxy path balanced after clean read');
  assert.equal(guard.cleanReadHits, 3);
  assert.equal(guard.syncFlushCount, 0);
});

test('M1082 nested guarded reads keep depth balanced and unwind fully on inner throw', () => {
  const state = { width: 100 };
  let guardRef = null;
  let innerDepth = null;
  let outerDepth = null;
  let nestedErr = null;
  const { scheduler, session } = makeScheduler(state, () => {
    // Runs inside scheduler.flush while the outer read is on the stack.
    // Depth is scoped to the flush-critical section: 1 during the outer
    // flush, 2 inside the nested read's flush attempt.
    outerDepth = guardRef.readDepth;
    try {
      guardRef.getBoundingClientRect({ instanceId: 'inst-1' });
    } catch (err) {
      nestedErr = err;
    }
    innerDepth = guardRef.readDepth;
  });
  const guard = createSyncReadGuard({ scheduler });
  guardRef = guard;

  writeLayout(scheduler, 180);
  assert.equal(guard.offsetWidth('inst-1'), 180, 'outer read still receives the flushed fresh box');
  assert.ok(nestedErr, 'nested read during active flush throws loudly instead of serving stale geometry');
  assert.match(nestedErr.message, /during active flush/);
  assert.equal(outerDepth, 1, 'during flush the outer read holds depth 1 (runGuardedRead entry)');
  assert.equal(innerDepth, 1, 'nested read released its depth in finally back to the outer 1 before the throw propagated');
  assert.equal(guard.readDepth, 0, 'guard fully unlocked after the throwing nested read');
  assert.equal(scheduler.flushing, false, 'scheduler flush flag released');
  assert.equal(guard.syncFlushCount, 1, 'only the outer flush counted; the nested throw did not flush');

  // The guard must not be stuck: a later write -> read cycle flushes once more.
  writeLayout(scheduler, 260);
  assert.equal(guard.offsetWidth('inst-1'), 260);
  assert.equal(guard.syncFlushCount, 2, 'read after the throwing nested read flushes normally');
  assert.equal(session.calls.delta, 2);
  assert.equal(guard.readDepth, 0);
});

test('M1082 throwing guarded callback (scheduler flush failure) does not wedge the guard', () => {
  const state = { width: 100 };
  let failFlush = true;
  const session = {
    sendDelta() {
      if (failFlush) throw new Error('kernel down');
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
    sendFull() {
      if (failFlush) throw new Error('kernel down');
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
  };
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'inst-1', relativeRects: [0, 0, 100, 40] });
  const guard = createSyncReadGuard({ scheduler });

  writeLayout(scheduler, 999);
  assert.throws(
    () => guard.offsetWidth('inst-1'),
    (err) => err.name === 'SyncReadFlushError' && err.instanceId === 'inst-1',
    'flush failure surfaces as SyncReadFlushError, never as stale geometry',
  );
  assert.equal(guard.readDepth, 0, 'depth released even when performSyncFlush throws');
  assert.equal(scheduler.flushing, false, 'active-flush lock released after the throwing flush');

  // Recovery: faulted record, new write clears it, next read must flush fresh.
  failFlush = false;
  state.width = 176;
  writeLayout(scheduler, 176);
  const flushesBefore = guard.syncFlushCount;
  assert.equal(guard.offsetWidth('inst-1'), 176, 'read after the throwing callback flushes and returns fresh geometry');
  assert.equal(guard.syncFlushCount, flushesBefore + 1);
  assert.equal(guard.readDepth, 0);
});

test('M1082 throwing native reader propagates but leaves depth balanced and later reads working', () => {
  const state = { width: 100 };
  const { scheduler } = makeScheduler(state, (ops) => {
    const last = ops[ops.length - 1];
    if (last) state.width = last.styleId;
  });
  let readerThrows = true;
  const guard = createSyncReadGuard({
    scheduler,
    readNativeRect() {
      if (readerThrows) throw new Error('native rect boom');
      return null;
    },
  });
  const el = makeInstallTarget();
  guard.install(el);

  writeLayout(scheduler, 150);
  assert.throws(() => el.getBoundingClientRect(), /native rect boom/);
  assert.equal(guard.readDepth, 0, 'depth released when the native reader throws inside the guarded read');

  readerThrows = false;
  writeLayout(scheduler, 190);
  assert.equal(el.getBoundingClientRect().width, 190, 'guarded read works again after the throwing reader is fixed');
  assert.equal(guard.readDepth, 0);
});

test('M1082 throwing metrics hooks never swallow a fresh read or corrupt counters', () => {
  const state = { width: 100 };
  const { scheduler } = makeScheduler(state, (ops) => {
    const last = ops[ops.length - 1];
    if (last) state.width = last.styleId;
  });
  const guard = createSyncReadGuard({
    scheduler,
    metrics: {
      recordCleanRead() { throw new Error('clean hook boom'); },
      onCleanRead() { throw new Error('clean hook boom'); },
      recordSyncFlush() { throw new Error('flush hook boom'); },
      onSyncFlush() { throw new Error('flush hook boom'); },
    },
  });

  // Clean read: flush-free value must be returned despite both hooks throwing.
  assert.equal(guard.offsetWidth('inst-1'), 100, 'clean read returns geometry even when metrics hooks throw');
  assert.equal(guard.cleanReadHits, 1, 'cleanReadHits counted exactly once');
  assert.equal(guard.readDepth, 0);

  // Dirty read: flush happened, fresh value returned, hooks still throwing.
  writeLayout(scheduler, 170);
  assert.equal(guard.offsetWidth('inst-1'), 170, 'dirty read returns the flushed fresh box despite throwing flush hooks');
  assert.equal(guard.syncFlushCount, 1);

  // Later pass unaffected: another write/read cycle flushes exactly once more.
  writeLayout(scheduler, 210);
  assert.equal(guard.offsetWidth('inst-1'), 210);
  assert.equal(guard.syncFlushCount, 2);
  assert.equal(guard.readDepth, 0);
});

test('M1082 resetMetrics returns depth to 0 and clears counters without wedging the guard', () => {
  const state = { width: 100 };
  const { scheduler } = makeScheduler(state, (ops) => {
    const last = ops[ops.length - 1];
    if (last) state.width = last.styleId;
  });
  const guard = createSyncReadGuard({ scheduler });

  writeLayout(scheduler, 130);
  assert.equal(guard.offsetWidth('inst-1'), 130);
  assert.equal(guard.syncFlushCount, 1);

  guard.resetMetrics();
  assert.equal(guard.readDepth, 0, 'resetMetrics zeroes the re-entrancy depth counter');
  assert.equal(guard.syncFlushCount, 0);
  assert.equal(guard.cleanReadHits, 0);
  assert.equal(guard.flushHistory.length, 0);

  // Guard still functional and balanced afterwards.
  assert.equal(guard.offsetWidth('inst-1'), 130, 'clean read after reset serves the committed box');
  assert.equal(guard.cleanReadHits, 1);
  writeLayout(scheduler, 220);
  assert.equal(guard.offsetWidth('inst-1'), 220, 'dirty read after reset flushes fresh geometry');
  assert.equal(guard.syncFlushCount, 1);
  assert.equal(guard.readDepth, 0);
});

test('M1082 resetMetrics from inside the flush never drives readDepth negative (P2-1 regression)', () => {
  const state = { width: 100 };
  let guardRef = null;
  let depthAfterReset = null;
  let inDeltaDepth = null;
  const { scheduler } = makeScheduler(state, () => {
    // Runs inside scheduler.flush, driven by the outer guarded read.
    inDeltaDepth = guardRef.readDepth;
    guardRef.resetMetrics();
    depthAfterReset = guardRef.readDepth;
  });
  // A second dirty instance keeps the flush non-empty after the reset.
  scheduler.registerInstance({ instanceId: 'inst-2', relativeRects: [0, 0, 50, 10] });
  const guard = createSyncReadGuard({ scheduler });
  guardRef = guard;

  writeLayout(scheduler, 180);
  scheduler.markStyleChange('inst-2', { kind: 'layout', ops: [{ op: 0x05, nodeId: 202, styleId: 180 }] });
  assert.equal(guard.offsetWidth('inst-1'), 180, 'read returns fresh geometry despite mid-flush resetMetrics');
  assert.equal(inDeltaDepth, 1, 'outer read holds depth 1 inside the flush');
  assert.equal(depthAfterReset, 1, 'resetMetrics during an active read must not zero the outstanding increment');
  assert.equal(guard.readDepth, 0, 'depth unwinds to 0 exactly once -- never -1');

  // The guard stays usable: a fresh dirty read still tracks depth in
  // and out (no stuck or drifted counter). The same onDelta hook fires
  // again and observes a live in-flush depth.
  state.width = 260;
  writeLayout(scheduler, 260);
  assert.equal(guard.offsetWidth('inst-1'), 260);
  assert.equal(guard.readDepth, 0, 'balanced after the post-reset dirty read');
  assert.equal(inDeltaDepth, 1, 'second in-flush read still observed depth 1');
});

test('M1082 failed install rolls back atomically and leaves no half-installed state', () => {
  const state = { width: 100 };
  const { scheduler } = makeScheduler(state);
  const guard = createSyncReadGuard({ scheduler });
  const target = { instanceId: 'inst-1' };
  Object.defineProperty(target, 'offsetWidth', { value: 999, configurable: false, writable: false });

  assert.throws(() => guard.install(target), TypeError, 'install on a non-configurable property throws');
  assert.equal(
    Object.prototype.hasOwnProperty.call(target, 'getBoundingClientRect'),
    false,
    'names applied before the failure were rolled back',
  );
  assert.equal(target.offsetWidth, 999, 'the non-configurable original value is untouched');
  assert.equal(guard.uninstall(target), false, 'nothing was registered, so uninstall is a no-op');
  assert.equal(guard.readDepth, 0);

  // The guard itself is unaffected: a clean target installs and uninstalls fine.
  const clean = makeInstallTarget();
  guard.install(clean);
  assert.equal(clean.offsetWidth, 100, 'guarded read on a clean target serves scheduler geometry');
  assert.equal(guard.uninstall(clean), true);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'offsetWidth'), false, 'uninstall removes guarded own props that did not exist before');
});

test('M1082 re-install keeps the true originals: uninstall restores pre-guard values, not a dead guard', () => {
  const state = { width: 100 };
  const { scheduler } = makeScheduler(state);
  const guard = createSyncReadGuard({ scheduler });
  const el = { instanceId: 'inst-1', offsetWidth: 123 };

  guard.install(el);
  // An own numeric offsetWidth is the native value readNativeOriginal serves
  // back, so the guarded getter yields 123 here; the fidelity that matters
  // is that uninstall restores exactly that pre-guard value (not a captured
  // dead guard descriptor from a double install).
  assert.equal(el.offsetWidth, 123, 'guarded getter serves the native own value while installed');
  guard.install(el);
  assert.equal(el.offsetWidth, 123, 'second install stays guarded');
  assert.equal(guard.uninstall(el), true);
  assert.equal(el.offsetWidth, 123, 'uninstall restores the value from before the first install');
  assert.ok(!Object.prototype.hasOwnProperty.call(el, '__syncReadGuardInstalled'), 'install marker removed');
});

test('M1082 non-guarded passthrough stays unaffected across guard errors and resets', () => {
  const state = { width: 100 };
  const { scheduler, session } = makeScheduler(state, (ops) => {
    const last = ops[ops.length - 1];
    if (last) state.width = last.styleId;
  });
  const guard = createSyncReadGuard({ scheduler });

  // Foreign node with no instance association reads through the injected
  // native readers without touching the scheduler -- before and after errors.
  const nativeNode = { id: 'native-btn', tagName: 'BUTTON' };
  const nativeGuard = createSyncReadGuard({
    scheduler,
    readNativeRect() { return { x: 1, y: 2, width: 30, height: 15 }; },
    readNativeOffset(target, prop) { return prop === 'offsetWidth' ? 31 : 16; },
  });
  assert.equal(nativeGuard.getBoundingClientRect(nativeNode).width, 30);
  assert.equal(nativeGuard.offsetWidth(nativeNode), 31);
  assert.equal(scheduler.flushCalls, 0, 'passthrough never flushed the scheduler');

  // Poison the guarded path, then confirm passthrough still works unchanged.
  writeLayout(scheduler, 555);
  const throwingGuard = createSyncReadGuard({
    scheduler,
    readNativeRect() { throw new Error('boom'); },
  });
  assert.throws(() => throwingGuard.offsetWidth('inst-1'), /boom/);
  assert.equal(throwingGuard.readDepth, 0);
  assert.equal(nativeGuard.getBoundingClientRect(nativeNode).width, 30, 'passthrough unaffected by another guard throwing');
  assert.equal(nativeGuard.offsetWidth(nativeNode), 31);
  assert.equal(nativeGuard.syncFlushCount, 0);
  assert.equal(nativeGuard.readDepth, 0);

  // And the plain guard still flushes the pending write exactly once.
  assert.equal(guard.offsetWidth('inst-1'), 555);
  assert.equal(session.calls.delta, 1);
});
