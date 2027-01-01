import test from 'node:test';
import assert from 'node:assert/strict';

import { createResizeObserverService } from '../../src/air-webhost/resize-observer.mjs';

// M1011 loop-guard / lifecycle hardening for the virtual ResizeObserver:
// a callback that resizes its own target and re-enters checkSizes must not
// recurse without bound inside one frame (the Chrome "ResizeObserver loop
// completed with undelivered notifications" guard), unobserve/disconnect
// must stop entries immediately (including pending initial entries), and
// takeRecords must drain genuinely pending entries.

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function mockElement(width = 100, height = 100) {
  const el = {
    nodeType: 1,
    width,
    height,
    getBoundingClientRect() {
      return {
        x: 0, y: 0, left: 0, top: 0,
        right: this.width, bottom: this.height,
        width: this.width, height: this.height,
      };
    },
  };
  return el;
}

test('m1011: a size-toggling callback cannot loop forever within one checkSizes frame', async () => {
  const service = createResizeObserverService({});
  const el = mockElement(100, 100);
  const seen = [];
  const ro = new service.ResizeObserver((entries) => {
    seen.push(entries[0].contentRect.width);
    // The classic feedback loop: every notification flips the size and
    // synchronously asks for another size check.
    el.width = el.width === 100 ? 200 : 100;
    service.checkSizes();
  });
  ro.observe(el);
  await flushMicrotasks(); // initial delivery: 100 reported, toggles to 200, re-entry is guarded
  const afterInitial = seen.length;
  assert.ok(afterInitial >= 1 && afterInitial <= 3, `initial delivery bounded, got ${afterInitial} calls: ${seen}`);

  el.width = 100;
  assert.doesNotThrow(() => service.checkSizes());
  assert.ok(seen.length - afterInitial <= 3, `one frame stays bounded, got ${seen.length - afterInitial} extra calls: ${seen}`);

  // Each new external frame still delivers (the guard bounds a single
  // frame, it does not wedge the observer): the toggling callback fires
  // once for the frame and leaves a pending change for the next one.
  const before = seen.length;
  service.checkSizes();
  const delivered = seen.length - before;
  assert.ok(delivered >= 1 && delivered <= 2, `next frame delivers again, got ${delivered} calls: ${seen}`);
  ro.disconnect();
  service.dispose();
});

test('m1011: a callback that disconnects itself mid-delivery stops further entries in the same frame', async () => {
  const service = createResizeObserverService({});
  const el = mockElement(100, 100);
  const other = mockElement(100, 100);
  let selfCalls = 0;
  const otherSeen = [];
  const ro = new service.ResizeObserver(() => {
    selfCalls += 1;
    if (selfCalls === 2) ro.disconnect();
  });
  ro.observe(el);
  const roOther = new service.ResizeObserver((entries) => otherSeen.push(entries));
  roOther.observe(other);
  await flushMicrotasks();
  assert.equal(selfCalls, 1);

  el.width = 200;
  other.width = 200;
  service.checkSizes(); // delivers to ro (disconnects itself), then to roOther
  assert.equal(selfCalls, 2);
  assert.equal(otherSeen.length, 2, 'sibling observer still delivered in the same frame');

  el.width = 300;
  other.width = 300;
  service.checkSizes();
  assert.equal(selfCalls, 2, 'self-disconnected observer never fires again');
  assert.equal(otherSeen.length, 3);
  roOther.disconnect();
  service.dispose();
});

test('m1011: unobserve suppresses a pending initial entry and all later changes', async () => {
  const service = createResizeObserverService({});
  const el = mockElement(120, 80);
  let calls = 0;
  const ro = new service.ResizeObserver(() => { calls += 1; });
  ro.observe(el);
  ro.unobserve(el); // before the initial microtask runs
  await flushMicrotasks();
  assert.equal(calls, 0, 'pending initial entry dropped on unobserve');

  el.width = 240;
  service.checkSizes();
  assert.equal(calls, 0);

  // Re-observing after unobserve is a fresh subscription with a fresh initial entry.
  ro.observe(el);
  await flushMicrotasks();
  assert.equal(calls, 1);
  el.width = 300;
  service.checkSizes();
  assert.equal(calls, 2);
  ro.disconnect();
  service.dispose();
});

test('m1011: disconnect suppresses pending initial entries and stops size-change reports', async () => {
  const service = createResizeObserverService({});
  const el = mockElement(100, 100);
  let calls = 0;
  const ro = new service.ResizeObserver(() => { calls += 1; });
  ro.observe(el);
  ro.disconnect();
  await flushMicrotasks();
  assert.equal(calls, 0, 'pending initial entry dropped on disconnect');

  el.width = 500;
  service.checkSizes();
  assert.equal(calls, 0);
  service.dispose();
});

test('m1011: takeRecords never swallows a pending initial entry (M857 immediate-delivery contract)', async () => {
  const service = createResizeObserverService({});
  const el = mockElement(320, 240);
  const seen = [];
  const ro = new service.ResizeObserver((entries) => seen.push(entries));
  ro.observe(el);
  // Virtual delivery is immediate: there is no pending queue, so a drain
  // returns [] and the initial entry still reaches the callback. This is
  // the M857 contract the host relies on — draining must not eat the
  // initial notification fruit-ninja's canvas sizing depends on.
  assert.deepEqual(ro.takeRecords(), []);
  await flushMicrotasks();
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0].contentRect.width, 320);
  assert.equal(seen[0][0].contentRect.height, 240);

  el.width = 400;
  assert.deepEqual(ro.takeRecords(), [], 'size changes are delivered by checkSizes, not queued for drain');
  service.checkSizes();
  assert.equal(seen.length, 2);
  assert.equal(seen[1][0].contentRect.width, 400);
  ro.disconnect();
  service.dispose();
});

test('m1011: native takeRecords still drains the attached native observer', async () => {
  const nativeRecords = [{ target: 'native-target' }];
  class FakeNative {
    constructor(cb) { this.cb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return nativeRecords; }
  }
  const service = createResizeObserverService({ nativeCtor: FakeNative });
  const el = { nodeType: 1, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) };
  const ro = new service.ResizeObserver(() => {});
  ro.observe(el);
  assert.equal(ro.takeRecords(), nativeRecords, 'native records pass through by identity');
  ro.disconnect();
  service.dispose();
});

test('m1011: observing two targets batches both changes into a single callback invocation', async () => {
  const service = createResizeObserverService({});
  const a = mockElement(100, 100);
  const b = mockElement(50, 50);
  const calls = [];
  const ro = new service.ResizeObserver((entries) => calls.push(entries));
  ro.observe(a);
  ro.observe(b);
  await flushMicrotasks();
  assert.equal(calls.length, 2, 'each initial observation delivers separately');
  assert.equal(calls[0][0].target, a);
  assert.equal(calls[1][0].target, b);

  a.width = 120;
  b.height = 90;
  service.checkSizes();
  assert.equal(calls.length, 3, 'one batched invocation for the frame');
  assert.equal(calls[2].length, 2);
  assert.deepEqual(
    calls[2].map((e) => [e.contentRect.width, e.contentRect.height]),
    [[120, 100], [50, 90]],
  );
  ro.disconnect();
  service.dispose();
});
